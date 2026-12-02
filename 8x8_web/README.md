# 8x8_web — dedicated web control for the 8x8 LED matrix

A standalone, mobile-first web app to operate the panel (browse/search/paginate icons, set the
current icon, power on/off, brightness) — the same job as the MagicMirror `MMM-8x8` picker, but
hosted on **Cloudflare Pages**, behind **Google login (Cloudflare Access)**.

It reuses the **exact same UI** as the mirror via the shared [`8x8-ui`](https://github.com/delorty-fr/8x8-ui)
submodule (`vendor/8x8-ui`); only the data/transport differs.

## How it works

```
Browser ──(Cloudflare Access: Google)──▶ Pages (static public/) + Pages Functions (/api/*)
                                               ├─ browse/search/paginate ◀─ D1 (icon catalog)
                                               └─ current/set/power/brightness ◀─ AWS Lambda (proxy, adds X-Api-Key)
```

- **Browsing** runs off a **Cloudflare D1** copy of the icon catalog (fast pagination + name search;
  no AWS load, no 47k-icon bulk download — one page per request).
- **Live control** is proxied to the existing AWS Lambda; the `X-Api-Key` stays server-side (never in
  the browser), which also sidesteps CORS.
- **Auth** is 100% Cloudflare Access — no auth code in the app.

## Layout

```
site/            authored static files (index.html + fetch adapter app.js)
vendor/8x8-ui    shared UI submodule (renderer + view/flow + styles + fonts)
functions/api/   Pages Functions: categories, category-details, icons, search, current, set, power, brightness
lib/common.js    shared helpers (JSON, D1 row->icon, Lambda proxy)
db/schema.sql    D1 schema
scripts/         build.mjs (assemble public/), import-icons.mjs (catalog -> seed.sql)
test/            node --test suites (Functions over node:sqlite + fetch-adapter)
public/          build output served by Pages (gitignored)
```

## Prerequisites

- Node 18+ and the Cloudflare `wrangler` CLI (installed as a devDependency).
- The shared UI submodule checked out:  `git submodule update --init --recursive`
- A Cloudflare account; `npx wrangler login` once.

## Local development

```bash
npm install
git submodule update --init --recursive

# 1. Build static assets into public/
npm run build

# 2. Create a LOCAL D1 and load schema + a small catalog subset
npx wrangler d1 create esp_8x8                 # paste database_id into wrangler.toml
npx wrangler d1 execute esp_8x8 --local --file=db/schema.sql
npm run import -- --per-category 50            # writes db/seed.sql (balanced dev subset)
npx wrangler d1 execute esp_8x8 --local --file=db/seed.sql

# 3. Point the Lambda proxy at your API Gateway (local only) — create .dev.vars:
#    LAMBDA_URL="https://<id>.execute-api.us-west-2.amazonaws.com/<stage>/<res>"
#    LAMBDA_API_KEY="<x-api-key>"

# 4. Run it (builds + serves Functions + local D1)
npm run dev
```

`npm test` runs the Function + adapter suites headlessly (no Cloudflare needed).

## Deploy

```bash
# D1 (once)
npx wrangler d1 create esp_8x8                 # paste database_id into wrangler.toml
npx wrangler d1 execute esp_8x8 --remote --file=db/schema.sql

# Full 47k catalog — generate then import (import is far faster than execute for bulk):
npm run import                                 # full db/seed.sql from the MM catalog
npx wrangler d1 import esp_8x8 --remote --file=db/seed.sql

# Secrets (server-side; never in the client)
npx wrangler pages secret put LAMBDA_URL
npx wrangler pages secret put LAMBDA_API_KEY

# Ship
npm run deploy                                 # builds public/ then `wrangler pages deploy public`
```

### Google login (Cloudflare Access)

In the Cloudflare dashboard → **Zero Trust → Access → Applications**:

1. **Add a self-hosted application** over the Pages hostname (e.g. `esp-8x8-web.pages.dev`, and any custom domain).
2. **Login method**: add **Google** as an identity provider (Zero Trust → Settings → Authentication).
3. **Policy**: Allow · *Include* → **Emails** → `delorty@gmail.com` (add others as needed). Everyone else is blocked.

Access now gates the whole app + its `/api/*` Functions — unauthenticated requests never reach them.

## API (used by the fetch adapter in `site/app.js`)

| Route | Returns |
|-------|---------|
| `GET /api/categories` | `string[]` |
| `GET /api/category-details?category=` | `{ iconsCount }` |
| `GET /api/icons?category=&start=&end=` | `Icon[]` (inclusive slice) |
| `GET /api/search?query=&category=&start=&end=` | `{ iconsCount, icons }` |
| `GET /api/current` | current `Icon` + `{ poweredOff, brightness }` (Lambda) |
| `POST /api/set` `{iconRef}` · `POST /api/power` `{power}` · `POST /api/brightness` `{brightness}` | proxied to Lambda |
