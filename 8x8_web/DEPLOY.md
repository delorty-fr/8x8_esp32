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
- The shared UI source present at the repo root in `../8x8_ui` (first-party, part of this monorepo).
- A Cloudflare account; `npx wrangler@latest login` once.

## 1. Build + deploy the Worker

```bash
cd 8x8_esp32/8x8_web
npm install
npm run build                         # assembles public/ (site + ../8x8_ui)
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

Open the URL — the UI loads, shows the current icon, and Set / brightness (incl. off) work. Browsing/search
read D1 directly.

## 3. Google login — Cloudflare Access

One-time. The app itself has no auth; Cloudflare Access sits in front of the `8x8` Worker and only
lets your Google account in.

**Step 1 — Create a Google OAuth client (Google side).**
In [Google Cloud Console](https://console.cloud.google.com/) → **APIs & Services**:

1. **OAuth consent screen** → **External** → set an app name + your email → add `<your_email>`
   as a **Test user** (leave it in "Testing" — that's enough for a personal allow-list).
2. **Credentials → Create credentials → OAuth client ID → Application type: Web application.**
3. **Authorized redirect URIs → Add URI:**
   ```
   https://<your_team_domain>.cloudflareaccess.com/cdn-cgi/access/callback
   ```
   _(Your team domain + `/cdn-cgi/access/callback`. Cloudflare also shows this exact URL on the
   Add-Google screen in Step 2, so you can copy it from there.)_
4. **Create** → copy the **Client ID** and **Client secret**.

**Step 2 — Add Google as a Zero Trust Access IdP (Cloudflare side).**
Zero Trust → **Integrations → Identity providers → Add new → Google** → paste the **Client ID** +
**Client secret** → **Save** → click **Test** (it should bounce you through Google and report success).

**Step 3 — Create the Access application over the Worker.**
A raw `*.pages.dev` production URL can't be gated by Access, which is why the app is the **`8x8`
Worker** (with a custom domain you own on Cloudflare you could instead use the "Public DNS" app type).
Zero Trust → **Access → Applications → Add an application → Self-hosted → Workers**:

- **Scope:** the **`8x8`** Worker. ⚠️ **Never `8x8-api`** — gating it would lock out the ESP device
  and the mirror, which authenticate with the API key, not Google.
- **Type:** "A Worker production and preview URLs".
- **Identity provider:** select **Google** (uncheck **One-time PIN** if you want Google-only).
- **Policy:** create one — **Action: Allow** · Include → **Emails** → `<your_email>` (add others
  as needed). Everyone else is denied by default.
- Leave RDP/SSH/VNC options off (they're for infrastructure access, irrelevant here).

**Step 4 — Verify.** Open `https://8x8.<your-account>.workers.dev` in a private window → redirected to
Cloudflare Access → **Sign in with Google** → only the allow-listed email gets in.

**Fallback:** if you haven't set up the Google OAuth client yet, selecting **One-time PIN** in Step 3
secures the app immediately (Access emails a login code to `<your_email>`); switch the app's identity
provider to Google later with no other changes.

## Updating later

| Task | Command |
|------|---------|
| Ship code/UI changes | `npm run build && npx wrangler@latest deploy` |
| Change the shared UI | edit `../8x8_ui` directly, then redeploy |
| Refresh the icon catalog | in the `8x8_icons` repo: `npm run seed` then `npx wrangler@latest d1 import esp_8x8 --remote --file=seed.sql` |
| Change who can log in | edit the Access application policy (dashboard) |

## Local dev (no deploy)

Running the app locally (against the deployed backend via `./run_locally.sh`, or fully local with two
workers) — plus the hot-reload symlink loop and `npm test` — is covered in **[README.md](README.md) →
Run locally**.
