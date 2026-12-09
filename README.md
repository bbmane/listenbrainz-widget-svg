# Now Playing Widget

A lightweight widget, powered by a tiny serverless function, that shows
the track you are playing right now as an SVG card — drop it straight into
a GitHub profile README, a personal site, or anywhere else that accepts an
image URL (e.g. AniList).

The track comes straight from the
[Web Scrobbler](https://github.com/web-scrobbler/web-scrobbler) browser
extension, through its Webhook account: no third-party music account or
API key is involved.

Inspired by [kittinan/spotify-github-profile](https://github.com/kittinan/spotify-github-profile).

## Features

- The style is entirely based on the Novatorem theme made by [kittinan](https://github.com/kittinan): the widget shows artist, track title (scrolling marquee) and an animated equalizer
- Updates the moment the extension reports a new track, and switches to
  "Offline / Currently not playing" as soon as you pause
- Falls back to a clean "Offline / Currently not playing" state when
  nothing is playing
- Album art is embedded as base64 directly inside the SVG, so it still
  loads on sites that block external image domains (e.g. AniList)
- Covers are looked up from several sources, in order: the cover the
  extension read from the page itself, the page the track is playing from
  (Spotify, Bandcamp, SoundCloud, Deezer, Tidal), iTunes and Deezer (by
  track, then by album), and finally a YouTube thumbnail. Useful for
  niche/underground artists
- No API key needed, and fully self-hosted on your own free Vercel
  account — no third-party service holding your data

## Live example

[<img src='https://nowplaying-widget-svg.vercel.app/api?text_color=f0f6fc&bar_color=f0f6fc'> ](https://www.last.fm/user/bbmane)

## Prerequisites

Before you start, you need:

- The [Web Scrobbler browser extension](https://github.com/web-scrobbler/web-scrobbler), installed in the browser you listen to music in
- A [GitHub](https://github.com) account, to fork this repo
- A free [Vercel](https://vercel.com/signup) account, to host the widget
- A free [Upstash Redis](https://upstash.com/) database, which you can add from the Vercel Marketplace (see below)
- (Optional, for local development only) [Node.js](https://nodejs.org/) and the [Vercel CLI](https://vercel.com/docs/cli)

## Setup

1. **Deploy this repo to Vercel**:
   - Fork this repository
   - Go to [vercel.com/new](https://vercel.com/new) and import your fork
   - No build settings needed — Vercel auto-detects the `/api` folder
2. **Add a Redis store**: in your Vercel project open *Storage*, add
   *Upstash Redis* from the Marketplace and connect it to the project.
   The credentials are added to the project's environment variables
   automatically (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`,
   or the `KV_REST_API_*` equivalents — both are supported).
3. **Add the webhook secret** in your Vercel project settings
   (Project → Settings → Environment Variables):

   | Name             | Value                                                  |
   |------------------|--------------------------------------------------------|
   | `WEBHOOK_SECRET` | a long random string, e.g. from `openssl rand -hex 24` |

4. **Redeploy** so the new variables are picked up.
5. **Connect Web Scrobbler**: in the extension, go to Accounts, add a
   *Webhook* account and use this URL (with your own project name and secret):

   ```
   https://your-project.vercel.app/api/webhook?key=YOUR_SECRET
   ```

6. Embed the widget URL anywhere:

   ```md
   ![Now playing](https://your-project.vercel.app/api)
   ```
   or
   ```md
   [<img src='https://your-project.vercel.app/api'> ](https://github.com/your-username)
   ```

## Query parameters (optional)

All of these are optional. They are only useful if you want to override
something on the fly.

| Parameter          | Default       | Description                                              |
|--------------------|---------------|----------------------------------------------------------|
| `background_color` | `transparent` | Hex without `#` (e.g. `121212`) or a CSS keyword         |
| `border_radius`    | `12`          | Card corner radius in px (0–500)                         |
| `text_color`       | `6a6a6a`      | Hex without `#` for artist and track text                |
| `bar_color`        | `B3B3B3`      | Hex without `#` for the equalizer bars                   |
| `cover_radius`     | `0`           | Cover art corner radius in px (0–500)                    |
| `font_size`        | `17`          | Track title size in px (10–40), the artist is slightly larger |
| `width`            | `460`         | Card width in px (200–1000)                              |
| `height`           | `140`         | Card height in px (80–400), the cover scales with it     |

## How "now playing" works

Web Scrobbler sends an event to `/api/webhook` whenever a track starts,
resumes or is paused. The webhook stores the current state in Redis and the
widget reads it back when it is requested:

- **Playing**: the track is shown until the extension reports a pause, or
  until the track's duration (plus a little slack) has passed. The extension
  doesn't announce the end of a track, so the entry simply expires.
- **Paused, or nothing stored**: the card shows "Offline / Currently not
  playing".

Only music played in a browser with Web Scrobbler active is shown. Nothing
that plays on another device (a phone, a desktop player) reaches the widget.

## Troubleshooting

Add `?debug=1` to the widget URL (e.g. `https://your-project.vercel.app/api?debug=1`).
Instead of the image you get a JSON with the state stored by the webhook, the
last event received from the extension and which cover source was tried, used
or failed. It shows the track that is currently playing, which is the same
information the widget displays.

- `redis_configured: false` — the Redis credentials are missing from the
  Vercel environment variables.
- `last_webhook_event: null` — nothing has reached the webhook yet. Check
  the URL and the `key` in the extension, and that `WEBHOOK_SECRET` matches.
- `last_webhook_event` shows an event name that is not `nowplaying`,
  `resumedplaying` or `paused` — adjust the event names at the top of
  `api/webhook.js`.

## Local development

```bash
npm i -g vercel
vercel dev
```

Then create a `.env.local` file with `WEBHOOK_SECRET` and your Upstash
credentials (`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`), and
open `http://localhost:3000/api` in your browser.

To simulate the extension without opening a music site:

```bash
curl -X POST "http://localhost:3000/api/webhook?key=YOUR_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"eventName":"nowplaying","data":{"song":{"parsed":{"artist":"Some Artist","track":"Some Track","duration":200}}}}'
```

## License

GPL-3.0 — see [LICENSE](./LICENSE).
