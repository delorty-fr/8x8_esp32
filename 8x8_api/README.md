# 8x8_api — `8x8-api` backend for the 8x8 LED matrix

The live-state backend for the panel: a **Cloudflare Worker** (`8x8-api`) backed by **D1**, exposing
an HTTP API with **`X-Api-Key`** auth. The ESP32 device, the MagicMirror module, and the `8x8_web`
app all talk to it.

## Architecture

```mermaid
flowchart LR
  dev["ESP32 device"]
  mm["MagicMirror<br/>(node_helper)"]
  web["8x8_web Worker"]

  api["8x8-api Worker<br/>(this folder)"]
  d1[("D1 esp_8x8<br/>icons + config")]

  dev -- "X-Api-Key" --> api
  mm  -- "X-Api-Key" --> api
  web -- "X-Api-Key<br/>(service binding)" --> api
  api -- "read / write" --> d1
```

- **Auth:** every request must send header `X-Api-Key: <API_KEY>` (checked against the Worker secret
  `API_KEY`); otherwise `403`. This Worker is **not** behind Cloudflare Access — its clients are
  machines (device / mirror / the web Worker), which authenticate with the key, not Google.
- **State:** D1 `config` (prop `iconRef`) holds the live `{iconRef, brightness}` (brightness `0` = off,
  so it also gates power; the old `power` prop is retired but still read as off when present); D1 `icons`
  is the catalog. Both live entirely in D1 — no external services.
- **Shared D1:** the same `esp_8x8` database the `8x8_web` app reads for browse/search.

## HTTP contract (the compact device payload is byte-exact)

| Request                             | Response                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET` (no query)                    | the raw stored config string — the device's "current ref" change-check                        |
| `GET ?icon=<name>`                  | that icon's JSON (`404` if missing)                                                           |
| `GET ?current=esp`                  | compact **device payload** (text): `<mA>\n<frameCount>\n<delaysCSV>\n<64 hex>…` (≤120 frames) |
| `GET ?current=<any>`                | `{ ...icon, poweredOff, brightness }` JSON (mirror + web app; `poweredOff` ⇔ `brightness === 0`) |
| `POST {brightness\|iconRef}`        | update live state (brightness/iconRef precedence + validation); `brightness:0` turns the panel off |

The device payload is reproduced exactly: serpentine even-row reversal, brightness→milliamp map
(1/2/3 → 40/100/200 mA), 120-frame cap, per-frame delay default 100, and the all-off frame when
off (brightness 0). `name` is not unique in the catalog — `getIcon` returns the first match.

## What's in this folder

```
src/worker.js    the Worker: X-Api-Key auth, GET/POST routing, D1 access, device-payload builder
db/config.sql    the D1 `config` table (live state); the `icons` table + catalog come from the 8x8_icons repo
test/worker.test.mjs  node --test suite over node:sqlite (payload bytes, serpentine, off-frame,
                      POST precedence/validation, 403 without key)  →  npm test
wrangler.toml    Worker config: name "8x8-api", D1 binding (DB → esp_8x8). Secret API_KEY set separately.
package.json     scripts: dev / deploy / test
```

Bindings & secrets (on the `8x8-api` Worker):

- `DB` — the `esp_8x8` D1 database (icons catalog + config).
- `API_KEY` (secret) — the key clients send as `X-Api-Key`.

## Install

Prerequisites: Node 18+, a Cloudflare account, a recent wrangler (use `npx wrangler@latest`).

```bash
cd 8x8_esp32/8x8_api
npm install
npm test                 # optional: runs the Worker suite locally (no Cloudflare needed)
```

Local run (no deploy): put the key in a gitignored `.dev.vars`, then `npm run dev`:

```bash
printf 'API_KEY="<pick-a-key>"\n' > .dev.vars
npm run dev              # wrangler dev (uses a local D1 unless pointed --remote)
```

## Deploy

```bash
cd 8x8_esp32/8x8_api
npm install
```

1. **D1 database** (shared with `8x8_web`). Create it once and paste the printed `database_id` into
   `wrangler.toml` (same id in both projects):
   ```bash
   npx wrangler@latest d1 create esp_8x8
   ```
2. **Config table** (live state). The `icons` table + catalog come from the `8x8_icons` repo (step 3):
   ```bash
   npx wrangler@latest d1 execute esp_8x8 --remote --file=db/config.sql
   ```
3. **Icons schema + catalog** — built and loaded from the **`8x8_icons`** repo (cloned alongside;
   see its `README.md`). It owns the `icons` schema and the catalog; run, inside that repo:
   ```bash
   # in the 8x8_icons repo:
   npm run optimize            # icons/ -> icons_optimized/   (skip if already done)
   npm run seed                # icons_optimized/ -> seed.sql (add --per-category N for a subset)
   npx wrangler@latest d1 execute esp_8x8 --remote --file=schema.sql   # icons table + indexes
   npx wrangler@latest d1 import  esp_8x8 --remote --file=seed.sql     # the catalog
   ```
4. **Deploy + set the key** (rotate to a fresh one):
   ```bash
   npx wrangler@latest deploy                         # -> https://8x8-api.<account>.workers.dev
   KEY=$(openssl rand -hex 24); echo "SAVE THIS: $KEY"
   echo "$KEY" | npx wrangler@latest secret put API_KEY
   ```
5. **Seed live state** (so `?current=…` resolves an icon). Easiest — POST a real icon name through
   the Worker (it validates against D1):
   ```bash
   W=https://8x8-api.<account>.workers.dev
   curl -s -X POST -H "X-Api-Key: $KEY" -H 'Content-Type: application/json' -d '{"iconRef":"Batman"}' "$W"
   ```

Verify:

```bash
curl -s -H "X-Api-Key: $KEY" "$W/"                     # the stored config JSON string
curl -s -H "X-Api-Key: $KEY" "$W/?current=esp" | head -3   # 200 / <frameCount> / <delaysCSV>
curl -s -o /dev/null -w '%{http_code}\n' "$W/?current=1"   # 403 (no key = rejected)
```

## How clients "access" it

It's an API, not a web page — clients send `X-Api-Key` and point at the Worker URL:

- **ESP32 device** — `secrets.h`: `GET_ICON_URL="https://8x8-api.<account>.workers.dev/?current=esp"`
  (keep the **slash before `?`** — `HTTPClient` needs a path or it fails with `http -1`), `API_KEY="<KEY>"`;
  reflash. (The firmware strips the query for its base "ref" GET, so the bare URL must return the config string — it does.)
- **MagicMirror** — point the `MMM-8x8` module's backend URL + key at this Worker + `<KEY>`.
- **8x8_web Worker** — reaches this Worker over a **service binding** (`API`), sending `BACKEND_API_KEY`
  (= `<KEY>`) as `X-Api-Key`. See `../8x8_web/README.md`.

## Notes

- HTTPS only — the device uses `WiFiClientSecure` + `setInsecure()`, so the `*.workers.dev` cert is fine, but the URL can't be downgraded to HTTP.
- Keep `API_KEY` out of any pushed repo; it lives in Cloudflare secrets, the device `secrets.h`, and the (unpushed) mirror config only.
