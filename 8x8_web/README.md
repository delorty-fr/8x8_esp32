# 8x8_web — web control for the 8x8 LED matrix

A standalone, mobile-first web app to operate the physical 8x8 RGB LED panel: **browse / search /
paginate** the icon catalog, **set** the current icon, and change **brightness** (level **0 = off**,
so brightness also gates power) — the same job as the MagicMirror `MMM-8x8` picker, but hosted on **Cloudflare** and behind
**Google login (Cloudflare Access)**.

## Architecture

It's a **Cloudflare Worker** (`8x8`) that serves the UI as static assets and exposes a small `/api`:

```mermaid
flowchart LR
  br["Browser"]
  web["8x8 Worker (this folder)<br/>static UI + /api/*"]
  d1[("D1 esp_8x8<br/>icon catalog")]
  api["8x8-api Worker"]

  br  -- "Cloudflare Access<br/>(Google SSO)" --> web
  web -- "browse / search<br/>(direct)" --> d1
  web -- "control<br/>(service binding)" --> api
  api -- "read / write" --> d1
```

- **Browsing** reads the icon catalog from **Cloudflare D1** (`esp_8x8`) — fast pagination + name
  search, one page per request.
- **Live control** is forwarded to the **`8x8-api` Worker** (the backend that also serves the ESP32
  device and the mirror) over an internal **service binding** — the API key stays server-side and
  never reaches the browser.
- **Auth** is entirely Cloudflare Access (Google) — there is no auth code in the app.
- It's a Worker (not Pages) because a raw `*.pages.dev` production URL can't be placed behind Access;
  a Worker can (Access "Workers" application type). The backend `8x8-api` Worker + D1 are set up in
  [`../8x8_api/README.md`](../8x8_api/README.md).

The UI itself is the shared `8x8_ui` vanilla-JS core, which lives first-party in this monorepo at
[`../8x8_ui`](../8x8_ui) (the single source of truth) and is also used by the MagicMirror module.

## What's in this folder

```
site/            authored static files: index.html + app.js (the fetch adapter that implements the 8x8_ui api)
worker/index.js  Worker entry: serves static ASSETS and routes /api/* to the handlers below
functions/api/   per-route handlers: categories, category-details, icons, search, current, set, brightness
lib/common.js    shared helpers: JSON responses, D1 row→icon, pagination bounds, proxyBackend (→ 8x8-api)
../8x8_ui        shared UI source (renderer + view/flow + styles + fonts) — build copies it into public/vendor/
scripts/build.mjs       assembles everything into public/ (what the Worker serves) — no bundler
test/            node --test suites (handlers over node:sqlite + fetch-adapter)  →  npm test
wrangler.toml    Worker config: name "8x8", ASSETS, D1 binding (DB), service binding (API → 8x8-api)
public/          build output served by the Worker (gitignored)
```

Bindings & secrets (on the `8x8` Worker):

- `ASSETS` — the built static UI (`public/`).
- `DB` — the `esp_8x8` D1 database (browse/search).
- `API` — service binding to the `8x8-api` Worker (control routes).
- `BACKEND_API_KEY` (secret) — the key sent as `X-Api-Key` to `8x8-api`.
- `BACKEND_URL` (secret, optional) — public fallback target when the `API` binding isn't used (e.g. local dev).

## Install

Prerequisites: Node 18+, a Cloudflare account, and a recent wrangler (use `npx wrangler@latest`).

```bash
cd 8x8_esp32/8x8_web
npm install
npm test                                     # optional: runs the handler + adapter suites locally
```

## Run locally

Two ways, depending on whether you want to touch the deployed backend. **Cloudflare Access does not
apply on localhost**, so there's no Google login in local dev. `.dev.vars` is gitignored (safe for the key).

### Method A — against the deployed backend (simplest, full functionality)

Local code, bound to your real D1 + `8x8-api` via `--remote`:

```bash
cd 8x8_esp32/8x8_web                   # run everything below from the web app folder
npm install
npm run build
printf 'BACKEND_URL="https://8x8-api.<your_subdomain>.workers.dev"\nBACKEND_API_KEY="<the 8x8-api key>"\n' > .dev.vars
npx wrangler@latest dev --remote      # http://localhost:8787 — browse, Set, brightness (incl. off) all work
```

**Shortcut:** once `.dev.vars` exists, `./run_locally.sh` runs both steps in one go. It builds with
`scripts/build.mjs --dev`, which symlinks `public/vendor → ../8x8_ui` instead of copying — so you can
edit the shared UI in `../8x8_ui` and just **refresh the browser** to see the change, no rebuild.
(Plain `npm run build` / `npm run deploy` always copy real files, which is what a deploy needs.)

This is the **UI connected to the remote API**: your local code runs on a Cloudflare preview bound to
the **deployed** D1 + `8x8-api`, so the UI uses live catalog + live panel state. `--remote` is what
makes the bindings resolve to the real resources (the `API` service binding + `DB` only point at the
deployed ones in remote mode; plain local dev can't reach them). Served at `http://localhost:8787`,
and Access doesn't apply to localhost — so no Google login in dev.

> **The one snag — `cloudflared`.** The `--remote` preview runs on a `*.workers.dev` preview URL. If
> your Access application covers **preview** URLs, wrangler must authenticate through Access and asks
> you to install **`cloudflared`** (`brew install cloudflared`, then a one-time browser login).
> Two ways to avoid it:
>
> 1. **Scope Access to production only** — Zero Trust → your `8x8` app → set its Workers target to
>    *"A Worker production URLs"* (not "production and preview"). The preview URL is then ungated and
>    `wrangler@latest dev --remote` just works. (Production stays gated, so the live app is unaffected.)
> 2. **Install `cloudflared`** and accept the one-time Access login.
>
> Or skip the edge entirely with **Method B** (fully local, below).

### Method B — fully local, no cloud (two workers + local D1)

Run both workers; wrangler's dev registry wires the `API` service binding between them. Each
`wrangler dev` keeps its **own** local D1, so seed both (or pass a shared `--persist-to <dir>` to both):

```bash
# terminal 1 — the backend, local D1
cd ../8x8_api
npx wrangler@latest d1 execute esp_8x8 --local --file=../../8x8_icons/schema.sql
# build a subset in the 8x8_icons repo: npm run seed -- --per-category 50
npx wrangler@latest d1 execute esp_8x8 --local --file=../../8x8_icons/seed.sql
printf 'API_KEY="devkey"\n' > .dev.vars
npx wrangler@latest dev               # the 8x8-api worker

# terminal 2 — the web app (its BACKEND_API_KEY must equal 8x8-api's API_KEY)
cd ../8x8_web
npx wrangler@latest d1 execute esp_8x8 --local --file=../../8x8_icons/schema.sql   # web browse reads D1 directly
npx wrangler@latest d1 execute esp_8x8 --local --file=../../8x8_icons/seed.sql
printf 'BACKEND_API_KEY="devkey"\n' > .dev.vars
npm run build && npx wrangler@latest dev
```

*(`npm test` runs the handler + fetch-adapter suites with no Cloudflare at all. For pure UI tinkering
with mock data, open `../8x8_ui/dev/standalone.html`.)*

## Deploy

Deploying is a **Worker build + `wrangler deploy`**, the `BACKEND_API_KEY` / `BACKEND_URL` secrets
(the backend — `esp_8x8` D1 + the `8x8-api` Worker — must exist first, see
[`../8x8_api/README.md`](../8x8_api/README.md)), and a one-time **Cloudflare Access (Google login)**
gate in front of the `8x8` Worker.

The full step-by-step — build + deploy, the secrets, the Google OAuth + Access setup, and the
"updating later" table — lives in **[DEPLOY.md](DEPLOY.md)**.

## Access the page

Open **https://8x8.<your_subdomain>.workers.dev** → you're redirected to Cloudflare Access →
**Sign in with Google** → only allow-listed emails get in. Once signed in:

- the current icon is shown at the top; browse/search/paginate the catalog below;
- tap an icon then **Set** to push it to the panel;
- use the top-right control for **brightness** — a 4-level cycle **Off (0) → Low → Med → High**, where **Off** turns the panel off.

Changes made here, from the MagicMirror picker, and the physical panel all stay in sync — they share
the same `8x8-api` backend + D1 config.

Shipping changes later (code/UI, the shared `../8x8_ui`, the icon catalog, who can log in) is covered
by the update table in **[DEPLOY.md](DEPLOY.md)**.
