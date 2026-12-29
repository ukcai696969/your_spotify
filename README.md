![Build CI](https://github.com/Yooooomi/your_spotify/workflows/Nightly%20build%20CI/badge.svg)
![Release CI](https://github.com/Yooooomi/your_spotify/workflows/Release%20CI/badge.svg)
[![Donate](https://img.shields.io/badge/Donate-PayPal-green.svg)](https://www.paypal.com/donate/?hosted_button_id=BLAPT49PK9A8G)

<p align='center'>
  <img width="100%" src="https://user-images.githubusercontent.com/17204739/154752226-c2215a51-e20e-4ade-ac63-42c5abb25240.png">
</p>

# Your Spotify

**YourSpotify** is a self-hosted application that tracks what you listen and offers you a dashboard to explore statistics about it!
It's composed of a web server which polls the Spotify API every now and then and a web application on which you can explore your statistics.

# Table of contents

- [Prerequisites](#prerequisites)
- [Installation](#installation)
  - [Using docker](#using-docker-compose)
  - [Installing locally](#installing-locally-not-recommended)
  - [Environment](#environment)
  - [Advanced CORS settings](#advanced-cors-settings)
- [Cai's extras](#cais-extras)
- [Creating the Spotify application](#creating-the-spotify-application)
- [Importing past history](#importing-past-history)
  - [Supported import methods](#supported-import-methods)
    - [Privacy data](#privacy-data)
    - [Full privacy data](#full-privacy-data-recommended)
  - [Troubleshoot](#troubleshoot)
- [FAQ](#faq)
- [External guides](#external-guides)
- [Contributing](#contributing)
- [Sponsoring](#sponsoring)

# Prerequisites

1. You have to own a Spotify application ID that you can create through their [dashboard](https://developer.spotify.com/dashboard/applications).
2. You need to provide the **Server** environment the **public** AND **secret** key of the application (cf. [Installation](#installation)).
3. You need to provide an **authorized** redirect URI to the `docker-compose` file.

> A tutorial is available at the end of this readme.

# Installation

## Using `docker-compose`

Follow the [docker-compose-example.yml](https://github.com/Yooooomi/your_spotify/blob/master/docker-compose-example.yml) to host your application through docker.

```yml
services:
  server:
    image: yooooomi/your_spotify_server
    restart: always
    ports:
      - "8080:8080"
    links:
      - mongo
    depends_on:
      - mongo
    environment:
      API_ENDPOINT: http://localhost:8080 # This MUST be included as a valid URL in the spotify dashboard (see below)
      CLIENT_ENDPOINT: http://localhost:3000
      SPOTIFY_PUBLIC: __your_spotify_client_id__
      SPOTIFY_SECRET: __your_spotify_secret__

  web:
    image: yooooomi/your_spotify_client
    restart: always
    ports:
      - "3000:3000"
    environment:
      API_ENDPOINT: http://localhost:8080

  mongo:
    container_name: mongo
    image: mongo:8
    volumes:
      - ./your_spotify_db:/data/db

```

## Installing locally (not recommended)

You can follow the instructions [here](https://github.com/Yooooomi/your_spotify/blob/master/LOCAL_INSTALL.md). Note that you will still have to do the steps below.

## Environment

| Key | Default value (if any) | Description |
| :--- | :--- | :--- |
| CLIENT_ENDPOINT       | REQUIRED | The endpoint of your web application |
| API_ENDPOINT          | REQUIRED | The endpoint of your server |
| SPOTIFY_PUBLIC        | REQUIRED | The public key of your Spotify application (cf [Creating the Spotify Application](#creating-the-spotify-application)) |
| SPOTIFY_SECRET        | REQUIRED | The secret key of your Spotify application (cf [Creating the Spotify Application](#creating-the-spotify-application)) |
| TIMEZONE              | Europe/Paris | The timezone of your stats, only affects read requests since data is saved with UTC time |
| MONGO_ENDPOINT        | mongodb://mongo:27017/your_spotify | The endpoint of the Mongo database, where **mongo** is the name of your service in the compose file |
| PROMETHEUS_USERNAME             | _not defined_ | Prometheus basic auth username (see [here](https://github.com/Yooooomi/your_spotify/tree/master/apps/server#prometheus)) |
| PROMETHEUS_PASSWORD             | _not defined_ | Prometheus basic auth password |
| LOG_LEVEL             | info | The log level, debug is useful if you encouter any bugs |
| CORS                  | _not defined_ | List of comma-separated origin allowed (not required; defaults to CLIENT_ENDPOINT) |
| COOKIE_VALIDITY_MS    | 1h | Validity time of the authentication cookie, following [this pattern](https://github.com/vercel/ms) |
| MAX_IMPORT_CACHE_SIZE | Infinite | The maximum element in the cache when importing data from an outside source, more cache means less requests to Spotify, resulting in faster imports |
| MONGO_NO_ADMIN_RIGHTS | false | Do not ask for admin right on the Mongo database |
| PORT                  | 8080 | The port of the server, **do not** modify if you're using docker |
| FRAME_ANCESTORS       | _not defined_ | Sites allowed to frame the website, comma separated list of URLs (`i-want-a-security-vulnerability-and-want-to-allow-all-frame-ancestors` to allow every website) |

## Advanced CORS settings

**Manually specifying CORS configuration is not required for typical deployments.**  
99.9% of users do not need to worry about this, it is handled automatically.

If your use case requires the backend to be used from multiple frontend origins, you can manually adjust the `CORS` variable.
For example, a value of `origin1,origin2` will allow `origin1` and `origin2`.

# Cai's extras

This fork (`feature/cai-extras`) adds the following on top of upstream
YourSpotify. Everything optional is **off unless configured**; no extra
environment variable is required for the app to run as before.

## Features

- **Discord weekly recap** — a weekly summary of your listening (top
  tracks/artists, listening time, streaks) posted to a Discord channel via
  webhook. Disabled entirely when `DISCORD_WEBHOOK_URL` is unset.
- **Monthly Wrapped** — a Wrapped-style recap page for each calendar month,
  generated from your tracked history.
- **Streaks & listening calendar** — current/longest daily listening streaks
  and a calendar heatmap of how much you listened each day.
- **On repeat / forgotten** — tracks you have had on repeat recently, plus
  old favourites you have not played in a long time. The forgotten list can
  be saved back to Spotify as a **rediscover playlist** (creating it may ask
  you to re-authorise Spotify so the app can modify playlists).
- **File-first history import with slow deferred enrichment** -
  imported plays are stored immediately with placeholder
  album/artist details, then enriched from Spotify in tiny batches
  (default 5 ids every 4 minutes, under hourly/daily quota budgets,
  pausing around your clicks) so enrichment can never quota-lock
  playlist creation, login or polling. Polling (including the
  now-playing page) does not pause enrichment; it just queues ahead
  of it. Settings shows the waiting count and any pause. Tune with
  the `ENRICHMENT_*` variables below.
- **Now-playing public page** — an opt-in public page showing what is
  currently playing, for sharing without giving anyone an account. It is
  **off by default** and only served when `NOW_PLAYING_PUBLIC` is set to
  `true`; anyone with the link can then see the current track, so only
  enable it if you are happy with that.
- **Midnight theme** — a rich dark theme variant (deep indigo surfaces,
  violet-to-gold gradient accents; the accent colour is derived from the
  album artwork on the page when possible). Toggle it with the **Midnight**
  pill at the bottom-right of the web app. The choice is remembered in your
  browser and layers over your existing light/dark/follow setting, so
  turning Midnight off returns to exactly that setting.

## Extra environment variables (server)

| Key | Default value (if any) | Description |
| :--- | :--- | :--- |
| `DISCORD_WEBHOOK_URL` | _not defined_ | Discord channel webhook URL for the weekly recap. **Unset = recap disabled.** Treat it as a secret; never commit a real one. |
| `DISCORD_RECAP_DAY` / `DISCORD_RECAP_HOUR` / `DISCORD_RECAP_MINUTE` | `1` / `9` / `0` | When the weekly recap is sent (day 0=Sun..6=Sat, in your timezone; default Mondays 09:00). Only used when `DISCORD_WEBHOOK_URL` is set. |
| `TIMEZONE` | `Europe/Paris` | Timezone for recap/streak days. Set `Europe/London` in the UK (or set your timezone in app settings). |
| `NOW_PLAYING_PUBLIC` | `false` | Set to `true` to enable the public now-playing page. Anything else (or unset) keeps it disabled. |
| `ENRICHMENT_BATCH_SIZE` | `5` | Tracks/artists per deferred-enrichment batch call (1-10). A batch call costs roughly one Spotify quota unit per id, so this is kept tiny. The effective batch is clamped to the smaller of the hourly/daily budgets, so a budget below the batch size slows enrichment instead of pausing it forever; Settings shows the effective size. |
| `ENRICHMENT_INTERVAL_SECONDS` | `240` | Seconds between enrichment batches (60-3600). Enrichment is deliberately small and slow so playlist clicks, login and polling keep quota priority. |
| `ENRICHMENT_HOURLY_BUDGET` / `ENRICHMENT_DAILY_BUDGET` | `90` / `1200` | Rolling caps on enrichment quota units (ids attempted) per hour / per day. |
| `ENRICHMENT_USER_QUIET_SECONDS` | `120` | Enrichment pauses for this long after a discrete user action (playlist create/update, manual refresh, validated login, play). Polling and now-playing do not trigger this pause. |

## Deploying this fork (spotify.ukcai.uk)

Pushes to `feature/cai-extras` (or a manual run of the
**Docker publish (Cai's fork)** GitHub Actions workflow) build
`Dockerfile.server.production` / `Dockerfile.client.production` and publish:

- `ghcr.io/ukcai696969/your_spotify_server:latest` and `:feature-cai-extras`
- `ghcr.io/ukcai696969/your_spotify_client:latest` and `:feature-cai-extras`

> After the first publish, make both GHCR packages public (GitHub profile →
> Packages → each package → Package settings → Change visibility), unless
> the deployment host logs in to GHCR before pulling.

To run this fork instead of upstream, swap **only the two `image:` lines**
in your existing `docker-compose` file (Mongo and your volumes stay as they
are), and point the endpoints at the public site with the API served under
`/api`:

```yml
services:
  server:
    image: ghcr.io/ukcai696969/your_spotify_server:latest
    # ...existing ports/links/depends_on unchanged...
    environment:
      API_ENDPOINT: https://spotify.ukcai.uk/api
      CLIENT_ENDPOINT: https://spotify.ukcai.uk
      SPOTIFY_PUBLIC: __your_spotify_client_id__
      SPOTIFY_SECRET: __your_spotify_secret__
      TIMEZONE: Europe/London
      # Optional Cai's extras (delete or leave unset to keep them off):
      # DISCORD_WEBHOOK_URL: __your_discord_webhook_url__
      # DISCORD_RECAP_DAY: "0" # 0=Sun..6=Sat
      # DISCORD_RECAP_HOUR: "18"
      # DISCORD_RECAP_MINUTE: "0"
      # TIMEZONE: Europe/London # recap/streak timezone
      # NOW_PLAYING_PUBLIC: "false"

  web:
    image: ghcr.io/ukcai696969/your_spotify_client:latest
    # ...existing ports unchanged...
    environment:
      API_ENDPOINT: https://spotify.ukcai.uk/api
```

Pin `:feature-cai-extras` instead of `:latest` on both images if you want
exactly the branch build. Your reverse proxy should route
`https://spotify.ukcai.uk/` to the `web` service and
`https://spotify.ukcai.uk/api/` to the `server` service (stripping the
`/api` prefix before it reaches the server), and the Spotify application's
redirect URI must then be
`https://spotify.ukcai.uk/api/oauth/spotify/callback`.

# Creating the Spotify Application

For **YourSpotify** to work you need to provide a Spotify application **public** AND **secret** to the server environment.
To do so, you need to create a **Spotify application** [here](https://developer.spotify.com/dashboard/applications).

1. Click on **Create app**.
2. Fill out all the information.
3. Set the redirect URI, corresponding to your **server** location on the internet (or your local network) adding the suffix **/oauth/spotify/callback** (**/api/oauth/spotify/callback** if using the [linuxserver](https://github.com/linuxserver/docker-your_spotify) image).
- i.e: `http://localhost:8080/oauth/spotify/callback` or `http://home.mydomain.com/your_spotify_backend/oauth/spotify/callback`
4. Check **Web API**
5. Check **I understand and agree**
6. Hit **Settings** at the top right corner
7. Copy the **public** and the **secret** key into your `docker-compose` file under the name of `SPOTIFY_PUBLIC` and `SPOTIFY_SECRET`
   respectively.
8. Once you have created your application, Spotify wants you to register the users that will be able to access the application. (You don't need to do that for the account that created the application)
   1. Click the **User Management** button
   2. Enter the required information, a name and the email the user's Spotify account has been created with.
   3. (Optional) You can **Request extension** if you do not want to register the users by hand.

# Importing past history

By default, **YourSpotify** will only retrieve data for the past 24 hours once registered. This is a technical limitation. However, you can import previous data by two ways.

The import process uses cache to limit requests to the Spotify API. By default, the cache size is unlimited, but you can limit is with the `MAX_IMPORT_CACHE_SIZE` env variable in the **server**.

## Supported import methods

### Privacy data

> Takes a maximum of 5 days.
> Only gets you the last year of history.

- Request your **privacy data** at Spotify to have access to your history for the past year [here](https://www.spotify.com/us/account/privacy/).
- Head to the **Settings** page and choose the **Account data** method.
- Input your files starting with `StreamingHistoryX.json`.
- Start your import.

### Full privacy data (recommended)

> Takes a maximum of 30 days.
> Gets you the whole history since the creation of your account.

- Request your **Full privacy data** to have access to your history data since the creation of the account [here](https://www.spotify.com/us/account/privacy/).
- Head to the **Settings** page and choose the **Extended streaming history** method.
- Input your files starting with `Streaming_History_Audio_YYYY-YYYY_X.json`.
- Start your import.

## Troubleshoot

An import can fail:
- If the server reboots.
- If a request fails 10 times in a row.

A failed import can be retried in the **Settings** page. Be sure to clean your failed imports if you do not want to retry it as it will remove the files used for it.

It is safer to import data at account creation. Though **YourSpotify** detects duplicates, some may still be inserted.

# FAQ

> How can I block new registrations?

From an admin account, go to the **Settings** page and hit the **Disable new registrations** button.

> Songs don't seem to synchronize anymore.

This can happen if you revoked access on your Spotify account. To re-sync the songs, go to settings and hit the **Relog to Spotify** button.

> The web application is telling me it cannot retrieve global preferences.

This means that your web application can't connect to the backend. Check that your **API_ENDPOINT** env variable is reachable from the device you're using the platform from.

> A specific user does not use the application in the same timezone as the server, how can I set a specific timezone for him?

Any user can set his proper timezone in the settings, it will be used for any computed statistics. The timezone of the device will be used for everything else, such as song history.

# External guides

- [BreadNet](https://breadnet.co.uk/your-spotify-2022) installation tutorial

# Contributing

If you have any issue or any idea that could make the project better, feel free to open an [issue](https://github.com/Yooooomi/your_spotify/issues/new/choose). I'd love to hear about new ideas or bugs you are encountering.

# Sponsoring

I work on this project on my spare time and try to fix issues as soon as I can. If you feel generous and think this project and my investment are worth a few cents, you can consider sponsoring it with the button on the right, many thanks.

