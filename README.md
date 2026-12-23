# Kindle Progress Sync

A lightweight, **zero-dependency** Node.js server that syncs reading progress for **non-Amazon / Send-to-Kindle Personal Documents (`PDOC`)** directly from Amazon’s cloud Whispersync endpoints to **Goodreads** and **The StoryGraph**—no USB cable, no jailbreak, and no `npm install` required.

![Kindle Progress Sync Dashboard](docs/dashboard.png)

## Why this exists

Amazon’s web reader (`read.amazon.com`) doesn’t expose reading progress for Send-to-Kindle personal documents, and neither Goodreads nor The StoryGraph offer a public write API. Kindle Progress Sync bridges all three using:

* **Kindle cloud Whispersync (`PDOC`):** Registers a virtual Kindle for Android device via Amazon OAuth2 + PKCE (supports passkeys & 2FA) and queries Amazon’s internal Fiona/CDE endpoints with ADP RSA-SHA256 signatures.
* **Exact KFX percentage calculation:** Fetches the KFX `position_id_map` (`type 265`) `maxPid` via two tiny HTTP `Range` requests (~64 KB header + 64 bytes tail, cached once per book in SQLite) and aligns the `sidecar` query to the KFX `guid`, matching your Kindle’s exact `%`.
* **Embedded ISBN-13 extraction:** Reads the first 16 KB of the MOBI/KF8 header (`EXTH 104`) to pull ISBN-13s directly from the file for accurate matching even when filenames are messy.
* **Optional AI Title & ISBN Matcher (OpenRouter):** Grounds free Open Library + Google Books catalog lookups into a free OpenRouter model (default `nvidia/nemotron-3.5-lightning:free`, selectable via live dropdown) to clean messy filenames in batches of 5.
* **Built-in anti-block pacing:** Randomized human-like jitter between requests, per-cycle provider write caps, and 6-hour SQLite-persisted circuit breakers if Goodreads (AWS WAF) or StoryGraph (Cloudflare) ever challenges a request.

## Features

* **Zero external runtime dependencies** — uses Node’s built-in `node:sqlite`, `fetch`, `node:http`, and `node:crypto` (~35–40 MB RAM).
* **Full web dashboard** — connect Kindle (in-browser OAuth), Goodreads (cookie paste), StoryGraph (email/password login or cookie fallback), and OpenRouter (free models dropdown) right from the browser.
* **Live server-side progress bars** — separate progress banners for background **Sync** and **✨ AI Match Unmatched** that survive page refreshes.
* **Automatic `Done` detection** — marks books `>= 98%` (configurable) as `read` (`100%`) on both Goodreads and StoryGraph.
* **Optional auth gate** — protect the dashboard with `DASHBOARD_PASSWORD` or put it behind a reverse proxy with `forward_auth`.

## Quick Start

Requires **Node.js >= 22.5** (Node 24/26 recommended).

```bash
git clone https://github.com/pedrocolon93/kindle-progress-sync.git
cd kindle-progress-sync
cp .env.example .env
npm start
```

Open **http://127.0.0.1:8787** and:

1. **Connect Kindle:** Click **Connect / Re-register Kindle**, sign in with Amazon (passkey or 2FA), and paste the redirected `amazon.com/?openid.oa2.authorization_code=...` URL.
2. **Connect Goodreads:** Paste your logged-in `Cookie` header from `www.goodreads.com` DevTools → Network, then click **Save Cookie** → **Test**.
3. **Connect StoryGraph:** Sign in with your email & password (or use the **Paste Cookie** tab if Cloudflare challenges login), then click **Test**.
4. *(Optional)* **Connect OpenRouter:** Paste an [OpenRouter](https://openrouter.ai/) API key, pick a free model (default `nvidia/nemotron-3.5-lightning:free`), and click **Save**.
5. Click **Sync Now** (or let background polling run automatically every ~30 minutes with ±10% jitter).

## CLI Commands

```bash
npm start                     # Start web dashboard + background poller
npm run register              # Register virtual Kindle device via CLI
npm run deregister            # Deregister virtual Kindle device
npm run sync                  # Run one sync pass now
node src/cli.mjs sync --dry-run --max 20
npm run books                 # List tracked books from SQLite
node src/cli.mjs test-auth    # Verify Goodreads & StoryGraph sessions
```

## Deployment Notes

> **Tip on hosting & WAFs:** Goodreads (AWS WAF) and StoryGraph (Cloudflare) aggressively challenge **cloud datacenter IPs** (AWS/GCP/DigitalOcean) on cookie-authenticated requests. Running this server on a **home server / Raspberry Pi / residential IP** (via `systemd --user` + Caddy) avoids datacenter blocks completely.

* **Docker:** `docker compose up -d --build` (uses `Dockerfile` + `docker-compose.yml`, persists `./data`).
* **Caddy:** See [deploy/Caddyfile.snippet](deploy/Caddyfile.snippet) for a reverse proxy example (including `/health` for uptime monitors).

## Configuration (`.env`)

| Variable | Default | Description |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` in Docker) |
| `PORT` | `8787` | HTTP server port |
| `DASHBOARD_PASSWORD` | *(empty)* | Optional password to gate the web UI |
| `POLL_INTERVAL_MINUTES` | `30` | Background poll interval with ±10% jitter (`0` disables) |
| `INCLUDE_EBOK` | `false` | Also track Kindle Store purchases (`EBOK`), not just `PDOC` |
| `MAX_BOOKS_PER_POLL` | `40` | Number of most recent books to check per poll |
| `FINISHED_THRESHOLD` | `98` | Percentage at which a book is marked `read` / Done |
| `OPENROUTER_MODEL` | `nvidia/nemotron-3.5-lightning:free` | Default OpenRouter model for title/ISBN resolution |

## Disclaimer

This project uses unofficial, undocumented web and device protocols for personal library tracking. It is not affiliated with Amazon, Goodreads, or The StoryGraph. Use responsibly with conservative polling intervals.
