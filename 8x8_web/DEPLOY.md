# Deploying 8x8_web to Cloudflare

Puts the web UI on a Cloudflare **Worker** (`8x8`), backed by the shared **D1** catalog and the
**`8x8-api`** Worker for live control, behind **Google login (Cloudflare Access)**. Everything except
the Access login gate is CLI; the gate is dashboard-only.

Use a recent wrangler — prefix commands with **`npx wrangler@latest`** (Workers Static Assets needs a
current version). Run all commands from `8x8_web/`.

## Prerequisites

- The **`esp_8x8` D1 database** exists and is **seeded** (icons catalog + `config` table) and the
  **`8x8-api` Worker** is deployed — see **[`../8x8_api/README.md`](../8x8_api/README.md)** (backend +
  config table) and the **`8x8_icons`** repo (builds/imports the icon catalog).
- The shared UI submodule checked out: `git submodule update --init --recursive`.
- A Cloudflare account; `npx wrangler@latest login` once.

## 1. Build + deploy the Worker

```bash
cd 8x8_esp32/8x8_web
npm install
git submodule update --init --recursive
npm run build                         # assembles public/ (site + vendor/8x8-ui)
npx wrangler@latest deploy            # deploys the "8x8" Worker + static assets
```

→ URL: `https://8x8.<your-account>.workers.dev`. The **D1 binding** (`DB` → `esp_8x8`) and the
**service binding** (`API` → `8x8-api`) come from `wrangler.toml`.

## 2. Secrets — reach the 8x8-api Worker

`BACKEND_API_KEY` must be the **same key created for the `8x8-api` Worker** — see
[`../8x8_api/README.md`](../8x8_api/README.md) → *Deploy* → "set the key" (`wrangler secret put API_KEY`).

```bash
npx wrangler@latest secret put BACKEND_API_KEY    # paste: the 8x8-api API key
npx wrangler@latest secret put BACKEND_URL        # paste: https://8x8-api.<your-account>.workers.dev
```

Control routes reach `8x8-api` over the **`API` service binding**; `BACKEND_URL` is the fallback
(local dev / no binding). Worker secrets take effect immediately — no redeploy needed.

Sanity check (public until Access is set — step 3):

```bash
curl -s https://8x8.<your-account>.workers.dev/api/categories | head -c 120   # categories JSON from D1
```

Open the URL — the UI loads, shows the current icon, and Set / power / brightness work. Browsing/search
read D1 directly.

## 3. Google login — Cloudflare Access

Zero Trust (`one.dash.cloudflare.com`) → **Access → Add an application → Self-hosted → Workers**:

1. **Scope:** the **`8x8`** Worker. ⚠️ **Not `8x8-api`** — gating it would lock out the ESP device and
   the mirror (they authenticate with the API key, not Google).
2. **Type:** "A Worker production and preview URLs".
3. **Identity provider:** **Google**. Add it first under **Zero Trust → Integrations → Identity
   providers** (its redirect URI is `https://<your-team>.cloudflareaccess.com/cdn-cgi/access/callback`).
4. **Policy:** Action **Allow** · Include → **Emails** → your address.

Verify in a private window: `https://8x8.<your-account>.workers.dev` → redirected to Google → only
allow-listed emails get in.

> A raw `*.pages.dev` production URL can't be gated this way, which is why the app is a Worker, not a
> Pages project. With a custom domain you own on Cloudflare you could instead use the "Public DNS"
> Access type.

## Updating later

| Task | Command |
|------|---------|
| Ship code/UI changes | `npm run build && npx wrangler@latest deploy` |
| Pull a new shared-UI version | `git submodule update --remote vendor/8x8-ui` then redeploy |
| Refresh the icon catalog | in the `8x8_icons` repo: `npm run seed` then `npx wrangler@latest d1 import esp_8x8 --remote --file=seed.sql` |
| Change who can log in | edit the Access application policy (dashboard) |

## Local dev (no deploy)

```bash
npm run build
printf 'BACKEND_URL="https://8x8-api.<acct>.workers.dev"\nBACKEND_API_KEY="…"\n' > .dev.vars   # gitignored
npm run dev            # wrangler dev: local Worker serving public/ + /api/*
```

`npm test` runs the handler + fetch-adapter suites headlessly (no Cloudflare needed).
