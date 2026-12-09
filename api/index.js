import { getRedis, NOW_KEY, LAST_EVENT_KEY } from './_store.js';

// Identifies this widget to the third-party cover sources it contacts
const USER_AGENT = 'NowPlaying-Widget/3.0 (serverless SVG widget)';
const REQUEST_TIMEOUT_MS = 3000;
// After this many ms since the request started, no new cover source is tried
// and the widget answers with what it has. Image proxies (GitHub's camo,
// browsers) give up on slow images, which shows up as a broken image.
const COVER_BUDGET_MS = 5000;
// Hard cap for the whole cover lookup, counted from the start of the request,
// so a slow cover can never make the widget miss the platform's time limit.
const COVER_DEADLINE_MS = 9000;
// If Redis fails, the last track that was read successfully is shown for up
// to this long (about one song) instead of an error card.
const STALE_MAX_AGE_MS = 3 * 60 * 1000;
// Reading the stored state must be quick: if Redis is slow, the widget
// gives up rather than hanging.
const REDIS_TIMEOUT_MS = 2000;
// Covers bigger than this are skipped (they bloat the SVG and GitHub's
// image proxy may refuse them). The next cover source is tried instead.
const MAX_COVER_BYTES = 700 * 1024;
// Last successfully read track, kept in the memory of the serverless
// instance. Best effort only: a cold start or another instance starts empty.
let lastGood = null;

// Every outgoing request gets a timeout, so one slow service can never
// keep the whole widget hanging.
function withTimeout(init = {}, ms = REQUEST_TIMEOUT_MS) {
  return { ...init, signal: AbortSignal.timeout(ms) };
}

export default async function handler(req, res) {
  const debug = req.query.debug === '1';

  // Optional customization parameters, kittinan-style. Every value is
  // validated, because it ends up inside the SVG's CSS.
  const style = {
    width: clampNumber(req.query.width, 460, 200, 1000),
    height: clampNumber(req.query.height, 140, 80, 400),
    backgroundColor: toCssColor(req.query.background_color, 'transparent'),
    borderRadius: clampNumber(req.query.border_radius, 12, 0, 500),
    barColor: toCssColor(req.query.bar_color, '#B3B3B3'), // grey by default
    textColor: toCssColor(req.query.text_color, '#6a6a6a'),
    coverRadius: clampNumber(req.query.cover_radius, 0, 0, 500),
    fontSize: clampNumber(req.query.font_size, 17, 10, 40),
  };

  // Without a store there is nothing to show (?debug=1 still explains why).
  if (!getRedis() && !debug) {
    return sendErrorSvg(res, 'Storage not configured', style);
  }

  const startedAt = Date.now();

  try {
    // The browser extension (through the webhook) tells us what is playing
    // the moment it starts. Nothing stored (or expired) means "not playing".
    const webhookState = await readWebhookState();

    const isPlaying = !!webhookState && webhookState.state === 'playing';
    const source = !webhookState ? 'none' : isPlaying ? 'webhook' : 'webhook-paused';
    const meta = isPlaying ? metaFromWebhook(webhookState) : null;
    const trace = [];

    let albumArtBase64 = null;
    let displayArtist = 'Offline';
    let displaySong = 'Currently not playing';
    let trackUrl = null;

    if (meta) {
      displayArtist = escapeXml(meta.artist);
      displaySong = escapeXml(meta.track);
      trackUrl = pickTrackUrl(meta);

      const coverTimeLeft = Math.max(0, COVER_DEADLINE_MS - (Date.now() - startedAt));
      albumArtBase64 = await Promise.race([
        resolveCover(meta, trace, { startedAt, artUrl: webhookState.art || null }),
        new Promise((resolve) => setTimeout(() => resolve(null), coverTimeLeft)),
      ]);
    }

    // ?debug=1 shows what the webhook stored and how the cover was (or
    // wasn't) found, instead of the image. It echoes the currently stored
    // track, i.e. what the widget itself is showing anyway.
    if (debug) {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(JSON.stringify({
        elapsed_ms: Date.now() - startedAt,
        source,
        is_playing: isPlaying,
        redis_configured: !!getRedis(),
        webhook_state: webhookState,
        last_webhook_event: await readLastWebhookEvent(),
        cover_found: !!albumArtBase64,
        cover_trace: trace,
      }, null, 2));
    }

    // Offline, or nothing worked: locally generated placeholder (no
    // network involved, can never fail).
    if (!albumArtBase64) {
      albumArtBase64 = fallbackCoverDataUri();
    }

    lastGood = isPlaying
      ? { albumArt: albumArtBase64, artistName: displayArtist, trackName: displaySong, trackUrl, at: Date.now() }
      : null;

    res.setHeader('Content-Type', 'image/svg+xml');
    // The CDN answers instantly with the previous card (up to 2 minutes old)
    // and refreshes it in the background, so a slow cover lookup doesn't
    // make the viewer wait.
    res.setHeader('Cache-Control', 's-maxage=10, stale-while-revalidate=120');

    res.status(200).send(buildSvg({
      ...style,
      albumArt: albumArtBase64,
      artistName: displayArtist,
      trackName: displaySong,
      trackUrl: trackUrl ? escapeXml(trackUrl) : null,
      isPlaying,
    }));
  } catch (err) {
    console.error('[Widget] Error:', err.name, err.message, err.cause || '');

    // ?debug=1 shows why the widget fell into the error path, instead of
    // hiding it behind an error card.
    if (debug) {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(JSON.stringify({
        elapsed_ms: Date.now() - startedAt,
        error_name: err.name,
        error_message: err.message,
        error_cause: err.cause ? String(err.cause.code || err.cause.message || err.cause) : null,
        store_failure: !!err.storeFailure,
        has_recent_cached_track: !!(lastGood && Date.now() - lastGood.at < STALE_MAX_AGE_MS),
      }, null, 2));
    }

    // Redis failed but a track was read successfully a moment ago:
    // keep showing it instead of an error card.
    if (err.storeFailure && lastGood && Date.now() - lastGood.at < STALE_MAX_AGE_MS) {
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', 's-maxage=10');
      return res.status(200).send(buildSvg({
        ...style,
        albumArt: lastGood.albumArt,
        artistName: lastGood.artistName,
        trackName: lastGood.trackName,
        trackUrl: lastGood.trackUrl ? escapeXml(lastGood.trackUrl) : null,
        isPlaying: true,
      }));
    }

    // Any other problem stays visible instead of being masked.
    sendErrorSvg(res, err.storeFailure ? 'Temporarily unavailable' : 'Something went wrong', style);
  }
}

// ---------------------------------------------------------------------------
// Track reported by the browser extension (Web Scrobbler webhook).
// api/webhook.js stores it in Redis; here it is read back.
// ---------------------------------------------------------------------------
function withDeadline(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Returns the stored state if it exists and hasn't expired, otherwise null.
// A Redis failure throws an error flagged with `storeFailure`, so it can be
// told apart from "nothing is playing".
async function readWebhookState() {
  const redis = getRedis();
  if (!redis) return null;

  try {
    const state = await withDeadline(redis.get(NOW_KEY), REDIS_TIMEOUT_MS);
    if (state && typeof state === 'object' && Number(state.expiresAt) > Date.now()) return state;
    return null;
  } catch (err) {
    err.storeFailure = true;
    throw err;
  }
}

// Only used by ?debug=1, to see which events the extension really sends.
async function readLastWebhookEvent() {
  const redis = getRedis();
  if (!redis) return null;

  try {
    return await withDeadline(redis.get(LAST_EVENT_KEY), REDIS_TIMEOUT_MS);
  } catch (err) {
    return { error: err.message };
  }
}

function metaFromWebhook(state) {
  return {
    track: state.track,
    artist: state.artist,
    album: state.album || '',
    originUrl: state.originUrl || '',
  };
}

// Where the cover should link to: the page the track is playing from.
// Only plain http(s) URLs are accepted, so nothing odd can end up in the
// href. Returns null when there is no such page (the cover is then not a link).
function pickTrackUrl(meta) {
  return typeof meta.originUrl === 'string' && /^https?:\/\//i.test(meta.originUrl)
    ? meta.originUrl
    : null;
}

// ---------------------------------------------------------------------------
// Cover from the page the music is playing from.
// Web Scrobbler sends the `originUrl` (the Bandcamp / Spotify / SoundCloud /
// YouTube page of the track), so the cover can be read straight from the
// source instead of being guessed from a catalog.
// Only a short list of well-known hosts is ever contacted, because the
// URL comes from the browser extension.
// ---------------------------------------------------------------------------
const SPOTIFY_TRACK_RE = /^https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/[A-Za-z0-9]{22}/;
const OG_HOSTS = ['bandcamp.com', 'deezer.com', 'tidal.com'];
const YOUTUBE_HOSTS = ['youtube.com', 'youtu.be'];

function hostMatches(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

// A plain https URL with a real hostname (no IPs, no localhost/internal names)
function publicHttpsUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:') return null;
    if (!host.includes('.') || host.endsWith('.local') || host.endsWith('.internal')) return null;
    if (/^[\d.]+$/.test(host) || host.includes(':')) return null; // IPv4 / IPv6 literals
    return url;
  } catch (err) {
    return null;
  }
}

// Works out which service the track is playing from: { kind, url } or null
function sourceLinkFromOrigin(originUrl) {
  if (typeof originUrl !== 'string' || !originUrl) return null;

  const spotify = originUrl.match(SPOTIFY_TRACK_RE);
  if (spotify) return { kind: 'spotify', url: spotify[0] };

  const url = publicHttpsUrl(originUrl);
  if (!url) return null;
  const host = url.hostname.toLowerCase();

  if (hostMatches(host, 'soundcloud.com')) return { kind: 'soundcloud', url: url.href };
  if (YOUTUBE_HOSTS.some((domain) => hostMatches(host, domain))) return { kind: 'youtube', url: url.href };
  if (OG_HOSTS.some((domain) => hostMatches(host, domain))) return { kind: 'page', url: url.href };
  return null;
}

// Spotify's and SoundCloud's public oEmbed endpoints (no authentication)
// return the album art of a track — exactly the cover you see in the player.
async function fetchOembedThumbnail(endpoint, trackUrl, label) {
  try {
    const url = `${endpoint}${endpoint.includes('?') ? '&' : '?'}url=${encodeURIComponent(trackUrl)}`;
    const response = await fetch(url, withTimeout({
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    }));
    if (!response.ok) {
      console.warn(`[${label}] oEmbed HTTP ${response.status} for "${trackUrl}"`);
      return null;
    }

    const data = await response.json();
    const thumb = publicHttpsUrl(data.thumbnail_url);
    if (!thumb) {
      console.warn(`[${label}] oEmbed had no thumbnail for "${trackUrl}"`);
      return null;
    }
    return thumb.href;
  } catch (err) {
    console.warn(`[${label}] oEmbed error for "${trackUrl}":`, err.message);
    return null;
  }
}

// Reads the og:image (the share picture) of a track page, e.g. on Bandcamp
function extractOgImage(html) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    if (!/(?:property|name)=["']og:image["']/i.test(tag)) continue;
    const content = tag.match(/content=["']([^"']+)["']/i);
    if (content) return content[1].replace(/&amp;/g, '&');
  }
  return null;
}

async function fetchOgImage(pageUrl) {
  try {
    const response = await fetch(pageUrl, withTimeout({
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
    }));
    if (!response.ok) {
      console.warn(`[Source page] HTTP ${response.status} for "${pageUrl}"`);
      return null;
    }

    // A redirect must not lead us outside the hosts we trust
    const finalHost = new URL(response.url || pageUrl).hostname.toLowerCase();
    if (!OG_HOSTS.some((domain) => hostMatches(finalHost, domain))) {
      console.warn(`[Source page] Redirected to untrusted host "${finalHost}"`);
      return null;
    }

    const html = (await response.text()).slice(0, 500000);
    const image = publicHttpsUrl(extractOgImage(html));
    if (!image) {
      console.warn(`[Source page] No og:image found on "${pageUrl}"`);
      return null;
    }
    return image.href;
  } catch (err) {
    console.warn(`[Source page] Error for "${pageUrl}":`, err.message);
    return null;
  }
}

function fetchSourceArtwork(link) {
  if (link.kind === 'spotify') {
    return fetchOembedThumbnail('https://open.spotify.com/oembed', link.url, 'Spotify');
  }
  if (link.kind === 'soundcloud') {
    return fetchOembedThumbnail('https://soundcloud.com/oembed?format=json', link.url, 'SoundCloud');
  }
  if (link.kind === 'page') {
    return fetchOgImage(link.url);
  }
  return Promise.resolve(null);
}

// YouTube only offers a video frame, not the album cover, so it is used as
// a last resort. For "Topic" / art-track uploads the frame IS the cover.
function youtubeThumbnailUrl(link) {
  if (!link || link.kind !== 'youtube') return null;
  const url = new URL(link.url);
  const id = url.hostname.toLowerCase() === 'youtu.be'
    ? url.pathname.slice(1)
    : url.searchParams.get('v');
  return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : null;
}

// Tries every cover source in order of reliability and returns the first
// one that actually downloads as a valid image (as a base64 data URI).
// `trace` collects what happened at each step (used by ?debug=1).
async function resolveCover(meta, trace = [], { startedAt = Date.now(), artUrl = null } = {}) {
  const link = sourceLinkFromOrigin(meta.originUrl);

  const sources = [
    // 1. The cover the browser extension itself read from the page. It is
    //    exactly what the music site shows, and needs no search at all.
    ['webhook-art', async () => {
      const url = artUrl ? publicHttpsUrl(artUrl) : null;
      return url ? url.href : null;
    }],
    // 2. The page the track is playing from (Spotify, Bandcamp, SoundCloud...)
    ['source-page', async () => (link ? fetchSourceArtwork(link) : null)],
    // 3. Search iTunes, then Deezer (by track, then by album)
    ['itunes-deezer', () => findArtwork(meta.artist, meta.track, meta.album)],
    // 4. Last resort: the YouTube video thumbnail
    ['youtube-thumbnail', async () => youtubeThumbnailUrl(link)],
  ];

  for (const [name, getUrl] of sources) {
    if (Date.now() - startedAt > COVER_BUDGET_MS) {
      trace.push({ source: name, result: 'skipped (time budget spent)' });
      continue;
    }
    const url = await getUrl();
    if (!url) {
      trace.push({ source: name, result: 'nothing found' });
      continue;
    }
    const dataUri = await toBase64DataUri(url);
    trace.push({ source: name, url, result: dataUri ? 'used' : 'download failed' });
    if (dataUri) return dataUri;
  }
  return null;
}

// Accepts hex without # (e.g. "121212") or a plain CSS keyword (e.g. "white").
// Anything else falls back to the default, so a query parameter can never
// inject arbitrary markup or CSS into the SVG.
function toCssColor(value, fallback) {
  const v = String(value ?? '').trim();
  if (/^[0-9a-fA-F]{3,8}$/.test(v)) return `#${v}`;
  if (/^[a-zA-Z]+$/.test(v)) return v;
  return fallback;
}

// Parses a numeric query param, falling back to a default and clamping to a
// sane range. Prevents a bad/missing value from breaking the layout (NaN
// leaking into CSS, absurdly large/small dimensions, etc.).
function clampNumber(value, fallback, min, max) {
  const n = parseInt(value, 10);
  if (isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Store catalogs often list a track without the "(feat. X)" / "[Remix]"
// style annotations that scrobblers keep, so searching with the raw title
// can miss an otherwise perfectly findable track. Stripping that out
// before searching noticeably improves the hit rate.
function cleanArtistForSearch(artist) {
  if (!artist) return '';
  return artist
    .replace(/\s*&\s*/g, ', ')
    .replace(/\s+(feat\.?|ft\.?|with)\s+/gi, ', ')
    .replace(/[([][^)\]]*\b(remix|remaster(ed)?|live|edit|version)\b[^)\]]*[)\]]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanTrackForSearch(title) {
  if (!title) return '';
  return title
    .replace(/\s*&\s*/g, ' and ')
    .replace(/[([][^)\]]*\b(feat\.?|ft\.?|with)\b[^)\]]*[)\]]/gi, '')
    .replace(/[([][^)\]]*\b(remix|remaster(ed)?|live|edit|version)\b[^)\]]*[)\]]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Try to fetch a cover from the iTunes Search API
// (public, free, no API key required).
async function fetchItunesArtwork(query, entity = 'song') {
  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=${entity}&limit=1`;
    const response = await fetch(url, withTimeout());
    if (!response.ok) {
      console.warn(`[iTunes] HTTP ${response.status} for "${query}" (${entity})`);
      return null;
    }

    const data = await response.json();
    const artworkUrl = data.results && data.results[0] && data.results[0].artworkUrl100;
    if (!artworkUrl) {
      console.warn(`[iTunes] No results for "${query}" (${entity})`);
      return null;
    }

    // artworkUrl100 is 100x100, ask for a bigger version
    return artworkUrl.replace('100x100bb', '400x400bb');
  } catch (err) {
    console.warn(`[iTunes] Error for "${query}" (${entity}):`, err.message);
    return null;
  }
}

// Deezer's search API (public, free, no API key required either). Its
// catalog doesn't fully overlap with iTunes, so it occasionally finds art
// for niche/underground artists that Apple's catalog is missing.
async function fetchDeezerArtwork(query, type = 'track') {
  try {
    const url = `https://api.deezer.com/search/${type}?q=${encodeURIComponent(query)}&limit=1`;
    const response = await fetch(url, withTimeout());
    if (!response.ok) {
      console.warn(`[Deezer] HTTP ${response.status} for "${query}" (${type})`);
      return null;
    }

    const data = await response.json();
    const result = data.data && data.data[0];
    if (!result) {
      console.warn(`[Deezer] No results for "${query}" (${type})`);
      return null;
    }

    const artworkUrl = type === 'album'
      ? result.cover_big || result.cover_medium
      : result.album && (result.album.cover_big || result.album.cover_medium);
    return artworkUrl || null;
  } catch (err) {
    console.warn(`[Deezer] Error for "${query}" (${type}):`, err.message);
    return null;
  }
}

// Tries, in order: iTunes and Deezer by track title, then — if the track
// itself has no match — iTunes and Deezer by album name (album-level
// search succeeds more often for obscure/underground artists).
async function findArtwork(artist, track, album) {
  const cleanArtist = cleanArtistForSearch(artist);
  const cleanTrack = cleanTrackForSearch(track);
  const cleanAlbum = album ? cleanTrackForSearch(album) : null;

  const trackQuery = `${cleanArtist} ${cleanTrack}`.trim();

  const byTrack =
    (await fetchItunesArtwork(trackQuery, 'song')) ||
    (await fetchDeezerArtwork(trackQuery, 'track'));
  if (byTrack) return byTrack;

  if (cleanAlbum) {
    const albumQuery = `${cleanArtist} ${cleanAlbum}`.trim();
    const byAlbum =
      (await fetchItunesArtwork(albumQuery, 'album')) ||
      (await fetchDeezerArtwork(albumQuery, 'album'));
    if (byAlbum) return byAlbum;
  }

  return null;
}

// Downloads the image and converts it to a data URI, so it ends up
// embedded directly inside the SVG instead of being an external link
// (useful for sites like AniList that block images from third-party
// domains).
// Some CDNs occasionally respond with a content-type header that claims to
// be an image while the body is actually an error page or truncated data.
// Trusting the header alone can embed corrupt bytes that show up as a
// broken-image icon in the browser, so the real file signature is checked.
function detectImageMimeType(buffer) {
  if (buffer.length < 500) return null; // too small to be a real cover, likely an error page or a truncated stub

  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (isJpeg) {
    // JPEGs must end with an End Of Image marker (FF D9). If it's
    // missing, the download was cut short mid-transfer.
    const lastTwo = buffer.subarray(-2);
    const hasEoiMarker = lastTwo[0] === 0xff && lastTwo[1] === 0xd9;
    return hasEoiMarker ? 'image/jpeg' : null;
  }

  if (buffer.toString('hex', 0, 8) === '89504e470d0a1a0a') {
    // PNGs must end with the IEND chunk
    const tail = buffer.subarray(-12).toString('ascii');
    return tail.includes('IEND') ? 'image/png' : null;
  }

  if (buffer.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';

  return null;
}

async function toBase64DataUri(url) {
  try {
    if (!url) throw new Error('Empty URL');

    const imgResponse = await fetch(url, withTimeout({
      headers: { 'User-Agent': USER_AGENT },
    }));

    if (!imgResponse.ok) throw new Error(`HTTP ${imgResponse.status}`);

    const buffer = Buffer.from(await imgResponse.arrayBuffer());
    // Covers taken from a music site can be huge; skip those so the SVG
    // stays light and the next source gets its chance.
    if (buffer.length > MAX_COVER_BYTES) throw new Error(`Image too large (${buffer.length} bytes)`);

    const realMimeType = detectImageMimeType(buffer);
    if (!realMimeType) throw new Error(`Response body is not a valid/complete image (${buffer.length} bytes)`);

    return `data:${realMimeType};base64,${buffer.toString('base64')}`;
  } catch (err) {
    console.warn(`[Cover download] Failed for "${url}":`, err.message);
    return null;
  }
}

function fallbackCoverDataUri() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200">
    <rect width="200" height="200" fill="#e0e0e0"/>
    <g transform="translate(52,52) scale(4)">
      <path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z" fill="#a3a3a3"/>
    </g>
  </svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

// The reference layout (460x140) uses a 100px cover. Scaling coverSize
// proportionally to height keeps that same ratio at other sizes, while
// clamping it so it never overflows the card's padding or shrinks into
// nothing on very small/large custom heights.
function computeCoverSize(height) {
  const REFERENCE_HEIGHT = 140;
  const REFERENCE_COVER = 100;
  const PADDING = 14;

  const scaled = Math.round(height * (REFERENCE_COVER / REFERENCE_HEIGHT));
  const maxAllowed = height - PADDING * 2;
  return Math.max(40, Math.min(scaled, maxAllowed));
}

// All style values arrive already validated (see the top of the handler).
// `trackUrl` is optional: without it the cover is simply not a link.
function buildSvg({ width, height, backgroundColor, borderRadius, barColor, textColor, coverRadius, fontSize, albumArt, artistName, trackName, trackUrl, isPlaying, title = 'Now playing' }) {
  const coverSize = computeCoverSize(height);
  const barsHtml = generateBars(60);
  const artistFontSize = fontSize + 3;

  const coverImg = `<img src="${albumArt}" width="${coverSize}" height="${coverSize}" class="cover" />`;
  const coverBlock = trackUrl
    ? `<a href="${trackUrl}" target="_blank" class="cover-link">${coverImg}</a>`
    : `<div class="cover-link">${coverImg}</div>`;

  return `
    <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" aria-labelledby="cardTitle" role="img">
      <title id="cardTitle">${escapeXml(title)}</title>
      <foreignObject width="${width}" height="${height}">
        <style>
          * { box-sizing: border-box; }

          .container {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji';
            display: flex;
            align-items: center;
            width: ${width}px;
            height: ${height}px;
            background-color: ${backgroundColor};
            border-radius: ${borderRadius}px;
            padding: 14px;
          }

          .cover-link {
            flex-shrink: 0;
            display: block;
            line-height: 0;
          }

          .cover {
            width: ${coverSize}px;
            height: ${coverSize}px;
            object-fit: cover;
            margin-right: 20px;
            border-radius: ${coverRadius}px;
          }

          .text-container {
            min-width: 0;
            flex: 1;
            overflow: hidden;
          }

          .artist {
            color: ${textColor};
            font-weight: 700;
            font-size: ${artistFontSize}px;
            line-height: 1.3;
            margin-bottom: 8px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            text-align: center;
          }

          .song-container {
            display: flex;
            white-space: nowrap;
            width: max-content;
            margin-bottom: 18px;
          }

          .song-container.animate {
            animation: marquee 9s linear infinite;
          }

          .song {
            color: ${textColor};
            font-size: ${fontSize}px;
            flex: 0 0 auto;
            padding-right: 48px;
          }

          @keyframes marquee {
            0%   { transform: translateX(0); }
            100% { transform: translateX(-33.3333%); }
          }

          #bars {
            display: flex;
            align-items: flex-end;
            height: 22px;
            width: 100%;
            overflow: hidden;
            gap: 3px;
          }

          .bar {
            width: 4px;
            border-radius: 2px;
            background-color: ${barColor};
            animation: sound 1.1s ease-in-out infinite alternate;
            animation-play-state: ${isPlaying ? 'running' : 'paused'};
          }

          @keyframes sound {
            0%   { height: 4px; }
            100% { height: 22px; }
          }
        </style>

        <div xmlns="http://www.w3.org/1999/xhtml" class="container">
          ${coverBlock}

          <div class="text-container">
            <div class="artist">${artistName}</div>

            <div class="song-container animate">
              <div class="song">${trackName}</div>
              <div class="song" aria-hidden="true">${trackName}</div>
              <div class="song" aria-hidden="true">${trackName}</div>
            </div>

            ${isPlaying ? `<div id="bars">${barsHtml}</div>` : ''}
          </div>
        </div>
      </foreignObject>
    </svg>
  `;
}

// Generates N bars with slightly randomized delay/duration for a more
// natural-looking equalizer effect, instead of a fixed set of bars.
function generateBars(count) {
  let bars = '';
  for (let i = 0; i < count; i++) {
    const delay = (Math.random() * -1.2).toFixed(2);
    const duration = (0.8 + Math.random() * 0.6).toFixed(2);
    bars += `<div class="bar" style="animation-delay:${delay}s; animation-duration:${duration}s;"></div>`;
  }
  return bars;
}

// Status stays 200 on purpose, because GitHub's image proxy (camo)
// refuses to display images served with error codes.
function sendErrorSvg(res, message, { backgroundColor, borderRadius }) {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.status(200).send(`
    <svg width="340" height="100" viewBox="0 0 340 100" xmlns="http://www.w3.org/2000/svg">
      <foreignObject width="340" height="100">
        <div xmlns="http://www.w3.org/1999/xhtml" style="
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
          width: 340px; height: 100px; background-color: ${backgroundColor};
          border-radius: ${borderRadius}px; display: flex; align-items: center;
          justify-content: center; color: #ff5555; font-size: 14px; box-sizing: border-box;">
          ${escapeXml(message)}
        </div>
      </foreignObject>
    </svg>
  `);
}

function escapeXml(unsafe) {
  return String(unsafe).replace(/[<>&'"]/g, function (c) {
    switch (c) {
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '&': return '&amp;';
      case '\'': return '&apos;';
      case '"': return '&quot;';
    }
  });
}
