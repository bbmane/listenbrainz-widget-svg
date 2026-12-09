// Receives the events Web Scrobbler sends to its "Webhook" account and keeps
// the current track in Redis, so the widget doesn't have to wait for
// ListenBrainz to hand it back.
//
// Set in the extension (Accounts -> Add Webhook):
//   https://your-project.vercel.app/api/webhook?key=YOUR_SECRET
// and in Vercel: WEBHOOK_SECRET=YOUR_SECRET
//
// Web Scrobbler wants a 200 on every request, otherwise it reports an error
// for this account. So unknown or irrelevant events are answered with 200 too.
import crypto from 'node:crypto';
import { getRedis, NOW_KEY, LAST_EVENT_KEY, PAUSED_TTL_SEC } from './_store.js';

// Event names are matched in one place so they're easy to fix if the
// extension uses different ones. Check the "last_webhook_event" field of
// the widget's ?debug=1 output to see what actually arrives.
const PLAYING_EVENTS = new Set(['nowplaying', 'resumedplaying']);
const PAUSE_EVENTS = new Set(['paused']);

const DEFAULT_TTL_SEC = 5 * 60;

export default async function handler(req, res) {
  // Harmless, and avoids trouble if the extension ever sends a preflight.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).end();

  // The URL is public, so without the secret anybody could push fake tracks.
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) {
    console.error('[Webhook] WEBHOOK_SECRET is not set');
    return res.status(500).end();
  }
  if (!safeEqual(req.query.key, secret)) return res.status(401).end();

  const redis = getRedis();
  if (!redis) {
    console.error('[Webhook] No Redis credentials found');
    return res.status(500).end();
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }

  const eventName = String((body && body.eventName) || '').toLowerCase();
  const song = body && body.data && body.data.song;

  try {
    await redis.set(LAST_EVENT_KEY, {
      eventName,
      receivedAt: Date.now(),
      track: song ? clip(song.parsed && song.parsed.track) : null,
    }, { ex: 24 * 60 * 60 });

    if (song && PLAYING_EVENTS.has(eventName)) {
      const ttl = playingTtlSec(song);
      const state = buildState('playing', song, ttl);
      if (state) await redis.set(NOW_KEY, state, { ex: ttl });
    } else if (song && PAUSE_EVENTS.has(eventName)) {
      const state = buildState('paused', song, PAUSED_TTL_SEC);
      if (state) await redis.set(NOW_KEY, state, { ex: PAUSED_TTL_SEC });
    }
    // Other events (scrobble, loved, ...) don't change what is playing.
  } catch (err) {
    console.error('[Webhook] Redis error:', err.message);
    return res.status(500).end();
  }

  res.status(200).end();
}

// Constant-time comparison, so the secret can't be guessed by timing.
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function clip(value, max = 300) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

// How long a "playing" entry stays valid. The extension doesn't announce the
// end of a track, so the entry simply expires after the track's duration
// (plus a little slack). Without a duration, a safe default is used.
function playingTtlSec(song) {
  const duration = Number((song.parsed && song.parsed.duration) || (song.processed && song.processed.duration));
  if (!Number.isFinite(duration) || duration <= 0) return DEFAULT_TTL_SEC;
  return Math.min(20 * 60, Math.max(60, Math.ceil(duration) + 30));
}

// Keeps only what the widget needs, with sizes capped. "processed" holds the
// values after the user's edits/regex rules in the extension, "parsed" is
// what the connector read from the page.
function buildState(state, song, ttlSec) {
  const parsed = song.parsed || {};
  const processed = song.processed || {};

  const track = clip(processed.track || parsed.track);
  const artist = clip(processed.artist || parsed.artist);
  if (!track || !artist) return null;

  const art = parsed.trackArt || (song.metadata && song.metadata.trackArtUrl) || null;

  return {
    state,
    track,
    artist,
    album: clip(processed.album || parsed.album),
    originUrl: clip(parsed.originUrl, 2048),
    // The widget validates this again before downloading anything
    art: typeof art === 'string' && /^https:\/\//i.test(art) ? clip(art, 2048) : null,
    at: Date.now(),
    expiresAt: Date.now() + ttlSec * 1000,
  };
}
