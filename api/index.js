import { getRedis, NOW_KEY, LAST_EVENT_KEY } from './_store.js';

const LISTENBRAINZ_API = 'https://api.listenbrainz.org/1';
// MetaBrainz asks API clients to identify themselves with a descriptive User-Agent
const USER_AGENT = 'ListenBrainz-NowPlaying-Widget/2.0 (serverless SVG widget)';
const REQUEST_TIMEOUT_MS = 3000;
// After this many ms since the request started, no new cover source is tried
// and the widget answers with what it has. Image proxies (GitHub's camo,
// browsers) give up on slow images, which shows up as a broken image.
const COVER_BUDGET_MS = 5000;
// ListenBrainz's API can be very slow under load, so the playing-now call
// gets a generous timeout: a slow answer is better than no answer.
const PLAYING_NOW_TIMEOUT_MS = 8000;
// Hard cap for the whole cover lookup, counted from the start of the request,
// so a slow cover can never make the widget miss the platform's time limit.
const COVER_DEADLINE_MS = 9000;
// If ListenBrainz fails, the last track that was read successfully is shown
// for up to this long (about one song) instead of the last.fm card.
const STALE_MAX_AGE_MS = 3 * 60 * 1000;
// Reading the webhook state must be quick: if Redis is slow, the widget
// just goes on with ListenBrainz.
const REDIS_TIMEOUT_MS = 2000;
// Covers bigger than this are skipped (they bloat the SVG and GitHub's
// image proxy may refuse them). The next cover source is tried instead.
const MAX_COVER_BYTES = 700 * 1024;
// Last successfully read track per user, kept in the memory of the serverless
// instance. Best effort only: a cold start or another instance starts empty.
const lastGood = new Map();

// Every outgoing request gets a timeout, so one slow service can never
// keep the whole widget hanging.
function withTimeout(init = {}, ms = REQUEST_TIMEOUT_MS) {
  return { ...init, signal: AbortSignal.timeout(ms) };
}

export default async function handler(req, res) {
  const username = String(req.query.username || process.env.LISTENBRAINZ_USERNAME || '').trim();

  // The webhook only ever carries the owner's own tracks, so it is used only
  // when the requested user is the one configured in LISTENBRAINZ_USERNAME.
  const ownerUsername = String(process.env.LISTENBRAINZ_USERNAME || '').trim();
  const isOwner = !!ownerUsername && username === ownerUsername;

  // last.fm profile used for the fallback card shown when ListenBrainz is
  // down. By default it's the same name as the ListenBrainz user, so nothing
  // needs to be configured. Only set ?lastfm_username=... (or LASTFM_USERNAME)
  // if the two accounts have different names.
  const lastfmUser = String(req.query.lastfm_username || process.env.LASTFM_USERNAME || username).trim();

  // Optional customization parameters, kittinan-style
  const backgroundColor = req.query.background_color || 'transparent';
  const borderRadius = req.query.border_radius || '12';
  const barColor = req.query.bar_color || 'B3B3B3'; // grey, always the same
  const textColor = req.query.text_color || '6a6a6a';
  const coverRadius = req.query.cover_radius || '0';
  const fontSize = clampNumber(req.query.font_size, 17, 10, 40);
  const width = clampNumber(req.query.width, 460, 200, 1000);
  const height = clampNumber(req.query.height, 140, 80, 400);

  if (!username) {
    return sendErrorSvg(res, 'Missing username', backgroundColor, borderRadius);
  }

  const startedAt = Date.now();

  try {
    // 1. The browser extension (through the webhook) knows what is playing
    //    the moment it starts, so it is asked first. Any problem with it
    //    (no Redis, timeout, nothing stored) just means "no answer".
    const webhookState = isOwner ? await readWebhookState() : null;

    let meta = null;
    let webhookArt = null;
    let source = 'listenbrainz';

    if (webhookState && webhookState.state === 'playing') {
      meta = metaFromWebhook(webhookState);
      webhookArt = webhookState.art || null;
      source = 'webhook';
    } else if (webhookState && webhookState.state === 'paused') {
      // Paused in the browser: show "not playing" right away. ListenBrainz
      // would still report the track for a while, so it isn't asked.
      meta = null;
      source = 'webhook-paused';
    } else {
      // 2. Nothing from the webhook (mobile scrobbler, extension closed,
      //    webhook not set up...): ListenBrainz exposes what a user is
      //    playing right now through a public endpoint, no API key needed.
      meta = await fetchPlayingNow(username);
    }

    const isPlaying = !!meta;
    const trace = [];

    let albumArtBase64 = null;
    let displayArtist = 'Offline';
    let displaySong = 'Currently not playing';
    let trackUrl = profileUrl(username);

    if (isPlaying) {
      const rawTrackName = String(meta.track_name || 'Unknown');
      const rawArtistName = String(meta.artist_name || 'Unknown artist');
      const rawAlbumName = String(meta.release_name || '');

      displayArtist = escapeXml(rawArtistName);
      displaySong = escapeXml(rawTrackName);
      trackUrl = pickTrackUrl(meta, username);

      const coverTimeLeft = Math.max(0, COVER_DEADLINE_MS - (Date.now() - startedAt));
      albumArtBase64 = await Promise.race([
        resolveCover(meta, rawArtistName, rawTrackName, rawAlbumName, trace, { startedAt, artUrl: webhookArt }),
        new Promise((resolve) => setTimeout(() => resolve(null), coverTimeLeft)),
      ]);
    }

    // ?debug=1 shows what the webhook / ListenBrainz report and how the
    // cover was (or wasn't) found, instead of the image. It only echoes
    // data that is already public on the user's ListenBrainz profile, plus
    // the track currently stored by the webhook.
    if (req.query.debug === '1') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(JSON.stringify({
        elapsed_ms: Date.now() - startedAt,
        source,
        is_playing: isPlaying,
        is_owner: isOwner,
        redis_configured: !!getRedis(),
        webhook_state: webhookState,
        last_webhook_event: isOwner ? await readLastWebhookEvent() : null,
        track_metadata: meta,
        cover_found: !!albumArtBase64,
        cover_trace: trace,
      }, null, 2));
    }

    // Offline, or nothing worked: locally generated placeholder (no
    // network involved, can never fail).
    if (!albumArtBase64) {
      albumArtBase64 = fallbackCoverDataUri();
    }

    if (isPlaying) {
      lastGood.set(username, { meta, albumArt: albumArtBase64, trackUrl, at: Date.now() });
    }

    res.setHeader('Content-Type', 'image/svg+xml');
    // The CDN answers instantly with the previous card (up to 2 minutes old)
    // and refreshes it in the background, so a slow ListenBrainz doesn't
    // make the viewer wait.
    res.setHeader('Cache-Control', 's-maxage=10, stale-while-revalidate=120');

    res.status(200).send(buildSvg({
      width,
      height,
      backgroundColor,
      borderRadius,
      barColor,
      textColor,
      coverRadius,
      fontSize,
      albumArt: albumArtBase64,
      artistName: displayArtist,
      trackName: displaySong,
      trackUrl: escapeXml(trackUrl),
      isPlaying,
    }));
  } catch (err) {
    console.error('[Widget] Error:', err.name, err.message, err.cause || '');

    // ?debug=1 shows why the widget fell into the error path, instead of
    // hiding it behind the fallback card.
    if (req.query.debug === '1') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(JSON.stringify({
        elapsed_ms: Date.now() - startedAt,
        error_name: err.name,
        error_message: err.message,
        error_cause: err.cause ? String(err.cause.code || err.cause.message || err.cause) : null,
        listenbrainz_failure: !!err.upstream,
        has_recent_cached_track: !!(lastGood.get(username) && Date.now() - lastGood.get(username).at < STALE_MAX_AGE_MS),
        would_show_lastfm_fallback: !!(lastfmUser && err.upstream),
      }, null, 2));
    }

    // ListenBrainz failed but a track was read successfully a moment ago:
    // keep showing it instead of an error/fallback card.
    const cached = lastGood.get(username);
    if (err.upstream && cached && Date.now() - cached.at < STALE_MAX_AGE_MS) {
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', 's-maxage=10');
      return res.status(200).send(buildSvg({
        width,
        height,
        backgroundColor,
        borderRadius,
        barColor,
        textColor,
        coverRadius,
        fontSize,
        albumArt: cached.albumArt,
        artistName: escapeXml(String(cached.meta.artist_name || 'Unknown artist')),
        trackName: escapeXml(String(cached.meta.track_name || 'Unknown')),
        trackUrl: escapeXml(cached.trackUrl),
        isPlaying: true,
      }));
    }

    // Only a genuine ListenBrainz failure (down, timeout, 429, 5xx) falls
    // back to the friendly last.fm card. Any other error (e.g. a bug in
    // the widget itself, or a wrong username) stays visible instead of
    // being masked by the fallback.
    if (lastfmUser && err.upstream) {
      return sendLastfmFallbackSvg(res, {
        width,
        height,
        backgroundColor,
        borderRadius,
        barColor,
        textColor,
        coverRadius,
        fontSize,
        lastfmUser,
      });
    }

    sendErrorSvg(res, err.userMessage || 'Something went wrong', backgroundColor, borderRadius);
  }
}

// ---------------------------------------------------------------------------
// Track reported by the browser extension (Web Scrobbler webhook).
// api/webhook.js stores it in Redis; here it is read back and reshaped like
// a ListenBrainz track_metadata object, so the rest of the widget (track
// link, cover lookup...) works exactly the same for both sources.
// ---------------------------------------------------------------------------
function withDeadline(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Returns the stored state if it exists and hasn't expired, otherwise null.
// It never throws: a broken or missing Redis must not break the widget.
async function readWebhookState() {
  const redis = getRedis();
  if (!redis) return null;

  try {
    const state = await withDeadline(redis.get(NOW_KEY), REDIS_TIMEOUT_MS);
    if (state && typeof state === 'object' && Number(state.expiresAt) > Date.now()) return state;
    return null;
  } catch (err) {
    console.warn('[Webhook state] Read failed:', err.message);
    return null;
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
    track_name: state.track,
    artist_name: state.artist,
    release_name: state.album || '',
    additional_info: state.originUrl ? { origin_url: state.originUrl } : {},
  };
}

// Returns the track_metadata of the track being played right now, or null
// if the user is not playing anything.
async function fetchPlayingNow(username) {
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await fetchPlayingNowRaw(username);
    } catch (err) {
      lastErr = err;
      // 404 (wrong user) and 429 (rate limit) are definitive answers:
      // retrying won't help, and for 429 it would only make things worse.
      if (err.userMessage) break;
      // After a timeout a second try would just double the wait and the load.
      if (err.name === 'TimeoutError' || err.name === 'AbortError') break;
      if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  // Timeouts, network errors, 5xx, broken JSON from an overloaded proxy,
  // 429... all mean "ListenBrainz isn't answering properly". Only a 404
  // (wrong username) is a configuration problem rather than an outage.
  if (lastErr.userMessage !== 'User not found') lastErr.upstream = true;
  throw lastErr;
}

async function fetchPlayingNowRaw(username) {
  const url = `${LISTENBRAINZ_API}/user/${encodeURIComponent(username)}/playing-now`;
  const response = await fetch(url, withTimeout({
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  }, PLAYING_NOW_TIMEOUT_MS));

  if (response.status === 404) {
    const err = new Error(`ListenBrainz user "${username}" not found`);
    err.userMessage = 'User not found';
    throw err;
  }
  if (response.status === 429) {
    const err = new Error('ListenBrainz rate limit hit');
    err.userMessage = 'Rate limited, retry soon';
    throw err;
  }
  if (!response.ok) {
    throw new Error(`ListenBrainz HTTP ${response.status}`);
  }

  const data = await response.json();
  const listen = data.payload && data.payload.listens && data.payload.listens[0];
  return listen && listen.track_metadata ? listen.track_metadata : null;
}

function profileUrl(username) {
  return `https://listenbrainz.org/user/${encodeURIComponent(username)}/`;
}

function lastfmProfileUrl(username) {
  return `https://www.last.fm/user/${encodeURIComponent(username)}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Where the cover (and the link behind it) should point. Only plain
// http(s) URLs are accepted, so nothing odd can end up in the href.
function pickTrackUrl(meta, username) {
  const info = meta.additional_info || {};
  const mapping = meta.mbid_mapping || {};

  if (typeof info.origin_url === 'string' && /^https?:\/\//i.test(info.origin_url)) {
    return info.origin_url;
  }
  if (UUID_RE.test(mapping.recording_mbid || '')) {
    return `https://musicbrainz.org/recording/${mapping.recording_mbid}`;
  }
  return profileUrl(username);
}

// ListenBrainz matches listens to MusicBrainz releases, and the Cover Art
// Archive hosts the covers for those releases.
function coverArtUrlFromMetadata(meta) {
  const mapping = meta.mbid_mapping || {};
  const info = meta.additional_info || {};

  if (UUID_RE.test(mapping.caa_release_mbid || '') && Number.isInteger(mapping.caa_id)) {
    return `https://coverartarchive.org/release/${mapping.caa_release_mbid}/${mapping.caa_id}-250.jpg`;
  }

  const releaseMbid = mapping.release_mbid || info.release_mbid;
  if (UUID_RE.test(releaseMbid || '')) {
    return `https://coverartarchive.org/release/${releaseMbid}/front-250`;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Cover from the page the music is playing from.
// Scrobblers such as Web Scrobbler send an `origin_url` (the Bandcamp /
// Spotify / SoundCloud / YouTube page of the track), so the cover can be
// read straight from the source instead of being guessed from a catalog.
// Only a short list of well-known hosts is ever contacted, because the
// URL comes from data submitted by a scrobbler.
// ---------------------------------------------------------------------------
const SPOTIFY_TRACK_RE = /^https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/[A-Za-z0-9]{22}/;
const SPOTIFY_URI_RE = /^spotify:track:([A-Za-z0-9]{22})$/;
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
function sourceLinkFromMetadata(meta) {
  const info = meta.additional_info || {};

  for (const candidate of [info.spotify_id, info.origin_url]) {
    if (typeof candidate !== 'string') continue;
    const link = candidate.match(SPOTIFY_TRACK_RE);
    if (link) return { kind: 'spotify', url: link[0] };
    const uri = candidate.match(SPOTIFY_URI_RE);
    if (uri) return { kind: 'spotify', url: `https://open.spotify.com/track/${uri[1]}` };
  }

  const url = publicHttpsUrl(info.origin_url);
  if (!url) return null;
  const host = url.hostname.toLowerCase();

  if (hostMatches(host, 'soundcloud.com')) return { kind: 'soundcloud', url: url.href };
  if (YOUTUBE_HOSTS.some((domain) => hostMatches(host, domain))) return { kind: 'youtube', url: url.href };
  if (OG_HOSTS.some((domain) => hostMatches(host, domain))) return { kind: 'page', url: url.href };
  return null;
}

// Spotify's public oEmbed endpoint (no authentication) returns the album
// art of a track — exactly the cover you see in the Spotify player.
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

// Playing-now entries usually have no MusicBrainz mapping yet (ListenBrainz
// computes it after a listen is saved), so ask the mapper directly.
async function fetchMusicBrainzCoverUrl(artist, track, album) {
  try {
    const params = new URLSearchParams({
      artist_name: artist,
      recording_name: track,
      metadata: 'true',
      inc: 'release',
    });
    if (album) params.set('release_name', album);

    const response = await fetch(`${LISTENBRAINZ_API}/metadata/lookup/?${params}`, withTimeout({
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    }));
    if (!response.ok) {
      console.warn(`[MusicBrainz lookup] HTTP ${response.status} for "${artist} - ${track}"`);
      return null;
    }

    const data = await response.json();
    const release = data.metadata && data.metadata.release;
    if (release && UUID_RE.test(release.caa_release_mbid || '') && Number.isInteger(release.caa_id)) {
      return `https://coverartarchive.org/release/${release.caa_release_mbid}/${release.caa_id}-250.jpg`;
    }
    if (UUID_RE.test(data.release_mbid || '')) {
      return `https://coverartarchive.org/release/${data.release_mbid}/front-250`;
    }

    console.warn(`[MusicBrainz lookup] No release found for "${artist} - ${track}"`);
    return null;
  } catch (err) {
    console.warn(`[MusicBrainz lookup] Error for "${artist} - ${track}":`, err.message);
    return null;
  }
}

// Tries every cover source in order of reliability and returns the first
// one that actually downloads as a valid image (as a base64 data URI).
// `trace` collects what happened at each step (used by ?debug=1).
async function resolveCover(meta, artist, track, album, trace = [], { startedAt = Date.now(), artUrl = null } = {}) {
  const link = sourceLinkFromMetadata(meta);

  const sources = [
    // 0. The cover the browser extension itself read from the page (only
    //    when the track comes from the webhook). It is exactly what the
    //    music site shows, and needs no search at all.
    ['webhook-art', async () => {
      const url = artUrl ? publicHttpsUrl(artUrl) : null;
      return url ? url.href : null;
    }],
    // 1. The cover ListenBrainz already matched (Cover Art Archive)
    ['listenbrainz-mapping', async () => coverArtUrlFromMetadata(meta)],
    // 2. The page the track is playing from (Spotify, Bandcamp, SoundCloud...)
    ['source-page', async () => (link ? fetchSourceArtwork(link) : null)],
    // 3. Ask ListenBrainz to match the track to MusicBrainz / Cover Art Archive
    ['musicbrainz-lookup', () => fetchMusicBrainzCoverUrl(artist, track, album)],
    // 4. Search iTunes, then Deezer (by track, then by album)
    ['itunes-deezer', () => findArtwork(artist, track, album)],
    // 5. Last resort: the YouTube video thumbnail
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

function toCssColor(value) {
  // Accepts both CSS keywords (transparent, white, ...) and hex without #
  return /^[0-9a-fA-F]{3,8}$/.test(value) ? `#${value}` : value;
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

// Fallback: try to fetch a cover from the iTunes Search API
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

// Second source: Deezer's search API (public, free, no API key required
// either). Its catalog doesn't fully overlap with iTunes, so it
// occasionally finds art for niche/underground artists that Apple's
// catalog is missing.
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

// Red "last.fm" placeholder cover, used by the fallback card when
// ListenBrainz is unreachable. Generated locally: no network involved.
function lastfmCoverDataUri() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200">
    <rect width="200" height="200" fill="#d51007"/>
    <text x="100" y="112" text-anchor="middle"
          font-family="Helvetica, Arial, sans-serif" font-size="40"
          font-weight="700" fill="#ffffff">last.fm</text>
  </svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

// Friendly card shown instead of "Something went wrong" when ListenBrainz
// is down: same look as the normal widget, but pointing to last.fm.
function sendLastfmFallbackSvg(res, opts) {
  res.setHeader('Content-Type', 'image/svg+xml');
  // Very short cache and no stale-while-revalidate: the card must disappear
  // quickly once ListenBrainz is back, instead of being served stale.
  // Status stays 200 on purpose, because GitHub's image proxy (camo)
  // refuses to display images served with error codes.
  res.setHeader('Cache-Control', 's-maxage=15');

  res.status(200).send(buildSvg({
    width: opts.width,
    height: opts.height,
    backgroundColor: opts.backgroundColor,
    borderRadius: opts.borderRadius,
    barColor: opts.barColor,
    textColor: opts.textColor,
    coverRadius: opts.coverRadius,
    fontSize: opts.fontSize,
    albumArt: lastfmCoverDataUri(),
    artistName: 'Visit last.fm',
    trackName: 'See recently played tracks',
    trackUrl: escapeXml(lastfmProfileUrl(opts.lastfmUser)),
    isPlaying: false,
    title: 'Listening activity on last.fm',
  }));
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

function buildSvg({ width, height, backgroundColor, borderRadius, barColor, textColor, coverRadius, fontSize, albumArt, artistName, trackName, trackUrl, isPlaying, title = 'Now playing on ListenBrainz' }) {
  const coverSize = computeCoverSize(height);
  const barsHtml = generateBars(60);
  const bgColor = toCssColor(backgroundColor);
  const txtColor = toCssColor(textColor);
  const artistFontSize = fontSize + 3;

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
            background-color: ${bgColor};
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
            color: ${txtColor};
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
            color: ${txtColor};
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
            background-color: ${toCssColor(barColor)};
            animation: sound 1.1s ease-in-out infinite alternate;
            animation-play-state: ${isPlaying ? 'running' : 'paused'};
          }

          @keyframes sound {
            0%   { height: 4px; }
            100% { height: 22px; }
          }
        </style>

        <div xmlns="http://www.w3.org/1999/xhtml" class="container">
          <a href="${trackUrl}" target="_blank" class="cover-link">
            <img src="${albumArt}" width="${coverSize}" height="${coverSize}" class="cover" />
          </a>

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

function sendErrorSvg(res, message, backgroundColor, borderRadius) {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.status(200).send(`
    <svg width="340" height="100" viewBox="0 0 340 100" xmlns="http://www.w3.org/2000/svg">
      <foreignObject width="340" height="100">
        <div xmlns="http://www.w3.org/1999/xhtml" style="
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
          width: 340px; height: 100px; background-color: ${toCssColor(backgroundColor)};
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
