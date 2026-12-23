# Kindle Progress Sync

Zero-dependency Node.js server that syncs reading progress for **non-Amazon / Send-to-Kindle Personal Documents (`PDOC`)** from Amazon’s cloud Whispersync endpoints to **Goodreads** and **The StoryGraph**, with a built-in web dashboard and optional **OpenRouter** AI title/ISBN matching.

## How it works

1. **Kindle cloud polling (no USB, no jailbreak):**
   * Registers a virtual Kindle for Android (`A3VNNDO1I14V03`) device via Amazon OAuth2 + PKCE (`/auth/token` → `/auth/register`) and signs requests with ADP RSA-SHA256.
   * Polls `FionaTodoListProxy/syncMetaData` for `PDOC` items and `FionaCDEServiceEngine/sidecar` for live `most_recent_read` / `lpr` positions.
   * Computes exact Kindle percentages via two tiny `Range` requests against the Kindle Digital Delivery KFX container (`position_id_map` `type 265` `maxPid`, cached once per book in SQLite) and extracts embedded ISBN-13 (`EXTH 104`) from the 16 KB MOBI/KF8 header.
2. **Goodreads & StoryGraph sync:**
   * Auto-matches books by ISBN-13 (fallback to cleaned title/author) and pushes shelf/status (`currently-reading` / `read` at `>= 98%`) and `%` diffs.
   * Built-in randomized request jitter, per-cycle write caps, and 6-hour SQLite-persisted circuit breakers on `403`/`429`/WAF/Cloudflare challenges.
3. **AI Title & ISBN Resolver (optional):**
   * Uses free Open Library + Google Books lookups grounded into an OpenRouter free model (default `nvidia/nemotron-3.5-lightning:free`, selectable via live dropdown) to clean messy filenames in batches of 5.

## Quick start

Requires **Node.js >= 22.5** (uses built-in `node:sqlite`, `fetch`, `http`, `crypto` — zero `npm install` needed).

```bash
cp .env.example .env
npm start
# Open http://127.0.0.1:8787
```

Or run via CLI:

```bash
npm run register          # Register virtual Kindle device (opens browser OAuth)
npm run sync              # Run one sync pass
npm run books             # List tracked books from SQLite
```

## Deployment

* **Residential host (recommended for Goodreads/StoryGraph WAF compatibility):** Run natively via `systemd --user` behind Caddy (with `forward_auth` or `DASHBOARD_PASSWORD`).
* **Docker:** See `Dockerfile`, `docker-compose.yml`, and `docker-compose.lightsail.yml`.
