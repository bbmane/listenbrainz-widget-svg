// Shared storage helper. The leading underscore keeps Vercel from exposing
// this file as an endpoint.
//
// The webhook writes the track reported by Web Scrobbler here, and the widget
// reads it back. A serverless function has no memory between invocations, so
// a small external store (Upstash Redis) is the simplest way to share state.
import { Redis } from '@upstash/redis';

// Where the "now playing" state lives, as { state, track, artist, ... }
export const NOW_KEY = 'widget:now';
// Last event received from the extension, only used by ?debug=1
export const LAST_EVENT_KEY = 'widget:last-event';
// After a "paused" event the widget keeps saying "not playing" for this long
// (and does not ask ListenBrainz, which would still report the paused track).
export const PAUSED_TTL_SEC = 180;

let client = null;

// Returns a Redis client, or null if no store is configured. The widget
// treats null as "no webhook data" and keeps working through ListenBrainz.
export function getRedis() {
  if (client) return client;

  // The Upstash integration on the Vercel Marketplace may expose the
  // credentials under either of these names, depending on how it was added.
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !token) return null;

  client = new Redis({ url, token });
  return client;
}
