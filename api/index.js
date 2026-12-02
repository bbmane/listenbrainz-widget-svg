const LISTENBRAINZ_API = 'https://api.listenbrainz.org/1';
// MetaBrainz asks API clients to identify themselves with a descriptive User-Agent
const USER_AGENT = 'ListenBrainz-NowPlaying-Widget/2.0 (serverless SVG widget)';
const REQUEST_TIMEOUT_MS = 5000;

// Every outgoing request gets a timeout, so one slow service can never
// keep the whole widget hanging.
function withTimeout(init = {}) {
  return { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
}

export default async function handler(req, res) {
  const username = String(req.query.username || process.env.LISTENBRAINZ_USERNAME || '').trim();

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

  try {
    // ListenBrainz exposes what a user is playing right now through a
    // public endpoint: no API key or authentication needed to read it.
    const meta = await fetchPlayingNow(username);
    const isPlaying = !!meta;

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

      albumArtBase64 = await resolveCover(meta, rawArtistName, rawTrackName, rawAlbumName);
    }

    // Offline, or nothing worked: locally generated placeholder (no
    // network involved, can never fail).
    if (!albumArtBase64) {
      albumArtBase64 = fallbackCoverDataUri();
    }

    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 's-maxage=10, stale-while-revalidate=30');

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
    console.error('[Widget] Error:', err.message);
    sendErrorSvg(res, err.userMessage || 'Something went wrong', backgroundColor, borderRadius);
  }
}

// Returns the track_metadata of the track being played right now, or null
// if the user is not playing anything.
async function fetchPlayingNow(username) {
  const url = `${LISTENBRAINZ_API}/user/${encodeURIComponent(username)}/playing-now`;
  const response = await fetch(url, withTimeout({
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  }));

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

// Spotify track links, as sent by scrobblers in origin_url / spotify_id.
const SPOTIFY_TRACK_RE = /^https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/[A-Za-z0-9]{22}/;
const SPOTIFY_URI_RE = /^spotify:track:([A-Za-z0-9]{22})$/;

function spotifyTrackUrl(meta) {
  const info = meta.additional_info || {};
  for (const candidate of [info.spotify_id, info.origin_url]) {
    if (typeof candidate !== 'string') continue;
    const link = candidate.match(SPOTIFY_TRACK_RE);
    if (link) return link[0];
    const uri = candidate.match(SPOTIFY_URI_RE);
    if (uri) return `https://open.spotify.com/track/${uri[1]}`;
  }
  return null;
}

// Spotify's public oEmbed endpoint (no authentication) returns the album
// art of a track — exactly the cover you see in the Spotify player.
async function fetchSpotifyArtwork(trackUrl) {
  try {
    const url = `https://open.spotify.com/oembed?url=${encodeURIComponent(trackUrl)}`;
    const response = await fetch(url, withTimeout({
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    }));
    if (!response.ok) {
      console.warn(`[Spotify] HTTP ${response.status} for "${trackUrl}"`);
      return null;
    }

    const data = await response.json();
    const thumb = data.thumbnail_url;
    if (typeof thumb !== 'string' || !/^https:\/\//.test(thumb)) {
      console.warn(`[Spotify] No thumbnail for "${trackUrl}"`);
      return null;
    }
    return thumb;
  } catch (err) {
    console.warn(`[Spotify] Error for "${trackUrl}":`, err.message);
    return null;
  }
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
async function resolveCover(meta, artist, track, album) {
  const sources = [
    // 1. The cover ListenBrainz already matched (Cover Art Archive)
    async () => coverArtUrlFromMetadata(meta),
    // 2. Spotify, when the scrobble comes from a Spotify track
    async () => {
      const link = spotifyTrackUrl(meta);
      return link ? fetchSpotifyArtwork(link) : null;
    },
    // 3. Ask ListenBrainz to match the track to MusicBrainz / Cover Art Archive
    () => fetchMusicBrainzCoverUrl(artist, track, album),
    // 4. Search iTunes, then Deezer (by track, then by album)
    () => findArtwork(artist, track, album),
  ];

  for (const getUrl of sources) {
    const url = await getUrl();
    if (!url) continue;
    const dataUri = await toBase64DataUri(url);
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

function buildSvg({ width, height, backgroundColor, borderRadius, barColor, textColor, coverRadius, fontSize, albumArt, artistName, trackName, trackUrl, isPlaying }) {
  const coverSize = computeCoverSize(height);
  const barsHtml = generateBars(60);
  const bgColor = toCssColor(backgroundColor);
  const txtColor = toCssColor(textColor);
  const artistFontSize = fontSize + 3;

  return `
    <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" aria-labelledby="cardTitle" role="img">
      <title id="cardTitle">Now playing on ListenBrainz</title>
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
