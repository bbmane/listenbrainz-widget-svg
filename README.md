# Now Playing Widget Based on ListenBrainz

A lightweight widget, powered by a tiny serverless function, that shows
your currently playing track as an SVG card — drop it straight into a
GitHub profile README, a personal site, or anywhere else that accepts an
image URL (e.g. AniList).

Inspired by [kittinan/spotify-github-profile](https://github.com/kittinan/spotify-github-profile),
but built on [ListenBrainz](https://listenbrainz.org), so it can catch and
show music playing from Spotify, Bandcamp, YouTube, etc. through a scrobbler.

> **Why ListenBrainz and not Last.fm?** This project started on Last.fm, but
> since 1 December 2026 Last.fm requires the owner of an API key to have a
> paid Pro subscription, even for reading data. ListenBrainz is free, open
> source, and its public endpoints need no API key at all.

## Features

- The style is entirely based on the Novatorem theme made by [kittinan](https://github.com/kittinan): the widget shows artist, track title (scrolling marquee) and an animated equalizer
- Falls back to a clean "Offline / Currently not playing" state when
  nothing is playing
- Album art is embedded as base64 directly inside the SVG, so it still
  loads on sites that block external image domains (e.g. AniList)
- Covers are looked up from several sources, in order: the Cover Art Archive
  (via ListenBrainz's MusicBrainz matching), the page the track is playing
  from (Spotify, Bandcamp, SoundCloud, Deezer, Tidal — taken from the link your
  scrobbler sends), a MusicBrainz lookup by artist and title, iTunes and Deezer
  (by track, then by album), and finally a YouTube thumbnail. Useful for
  niche/underground artists
- No API key needed, and fully self-hosted on your own free Vercel
  account — no third-party service holding your data

## Live example

[<img src='https://lastfm-widget-svg.vercel.app/api?text_color=f0f6fc&bar_color=f0f6fc'> ](https://www.last.fm/user/bbmane)

## Prerequisites

Before you start, you need:

- A free [ListenBrainz](https://listenbrainz.org/) account
- A scrobbler that sends your plays to ListenBrainz, so it actually knows what you're
  listening to — e.g. the great [Web Scrobbler browser extension](https://github.com/web-scrobbler/web-scrobbler)
  (add ListenBrainz in its settings), a mobile scrobbler app such as Pano Scrobbler, or all of these lol.
  You can keep scrobbling to Last.fm at the same time
- A [GitHub](https://github.com) account, to fork this repo
- A free [Vercel](https://vercel.com/signup) account, to host the widget
- (Optional) Your old Last.fm history can be imported at
  [listenbrainz.org/settings/import](https://listenbrainz.org/settings/import/)
- (Optional, for local development only) [Node.js](https://nodejs.org/) and the [Vercel CLI](https://vercel.com/docs/cli)

## Setup

1. **Deploy this repo to Vercel**:
   - Fork this repository
   - Go to [vercel.com/new](https://vercel.com/new) and import your fork
   - No build settings needed — Vercel auto-detects the `/api` folder
2. **Add 1 environment variable** in your Vercel project settings
   (Project → Settings → Environment Variables):

   | Name                    | Value                          |
   |-------------------------|--------------------------------|
   | `LISTENBRAINZ_USERNAME` | your ListenBrainz username     |

3. Redeploy, then embed the widget URL anywhere:

   ```md
   ![Now playing](https://your-project.vercel.app/api)
   ```
   or
   ```md
   [<img src='https://your-project.vercel.app/api'> ](https://listenbrainz.org/user/your-username/)
   ```

## Query parameters (optional)

All of these are optional — set the env var above and you're done.
These are only useful if you want to override something on the fly.

| Parameter          | Default       | Description                                              |
|--------------------|---------------|----------------------------------------------------------|
| `username`         | env var       | ListenBrainz username to look up                         |
| `background_color` | `transparent` | Hex without `#` (e.g. `121212`) or a CSS keyword         |
| `border_radius`    | `12`          | Card corner radius in px                                 |
| `text_color`       | `6a6a6a`      | Hex without `#` for artist and track text                |
| `bar_color`        | `B3B3B3`      | Hex without `#` for the equalizer bars                   |
| `cover_radius`     | `0`           | Cover art corner radius in px                            |
| `font_size`        | `17`          | Track title size in px (10–40), the artist is slightly larger |
| `width`            | `460`         | Card width in px (200–1000)                              |
| `height`           | `140`         | Card height in px (80–400), the cover scales with it     |

## Troubleshooting the cover

Add `?debug=1` to the widget URL (e.g. `https://your-project.vercel.app/api?debug=1`)
while a track is playing. Instead of the image you get a JSON with what
ListenBrainz reports for the current track and which cover source was tried,
used or failed. It only shows data that is already public on your ListenBrainz
profile.

## How "now playing" works

The widget shows a track only while your scrobbler reports it as currently
playing to ListenBrainz. When it stops (or your scrobbler stops reporting),
the card switches to "Offline / Currently not playing".

## Local development

```bash
npm i -g vercel
vercel dev
```

Then create a `.env.local` file with `LISTENBRAINZ_USERNAME`,
and open `http://localhost:3000/api` in your browser.

## License

GPL-3.0 — see [LICENSE](./LICENSE).
