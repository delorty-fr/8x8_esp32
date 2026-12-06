# 8x8 LED Matrix

A WiFi-connected **8×8 RGB LED matrix** that displays a pixel-art "icon" (static or **animated**)
fetched from the cloud. The icon can be changed remotely — from a phone-friendly **web app** or the
**MagicMirror** picker — and the physical panel updates on its next poll. Includes the ESP32
firmware, the cloud backend, both front-ends, and a 3D-printable enclosure.

Author: License: MIT — see [LICENSE](LICENSE).

> **This repo runs entirely on Cloudflare** — two Workers + a D1 database (see below).

---

## System architecture

```mermaid
flowchart LR
  dev["ESP32 + LED matrix<br/>(polls ~30s)"]
  mm["MagicMirror<br/>(MMM-8x8)"]
  br["Browser"]

  subgraph CF["Cloudflare"]
    web["8x8 Worker<br/>(web UI)"]
    api["8x8-api Worker<br/>(live-state API)"]
    d1[("D1 esp_8x8<br/>icons + config")]
  end

  dev -- "GET ?current=esp<br/>(X-Api-Key)" --> api
  mm  -- "X-Api-Key" --> api
  br  -- "Google login (Access)" --> web
  web -- "browse / search" --> d1
  web -- "control<br/>(service binding)" --> api
  api -- "read / write" --> d1
```

> The shared UI core **`8x8_ui`** lives first-party in this monorepo and feeds **both** the `8x8` web
> Worker and the MagicMirror module, so both front-ends render identically.

- **`8x8-api` Worker** is the single source of truth for _live state_ (which icon is shown, power,
  brightness). The device and mirror call it directly with an `X-Api-Key`; the web app reaches it
  over an internal service binding. It serves the device a compact per-frame payload and returns
  JSON to the UIs.
- **`8x8` Worker** is the web UI — it serves the app and proxies control to `8x8-api`; browse/search
  read the **D1** icon catalog directly. It sits behind **Cloudflare Access (Google login)**.
- **D1 `esp_8x8`** holds the ~47k-icon catalog plus the one-row live `config`, shared by both Workers.
- **`8x8_ui`** is the vanilla-JS UI (renderer + view/flow), the first-party source of truth at the
  repo root. The web Worker builds it into `public/vendor/`; the MagicMirror module pulls it on demand
  by running its own `update-8x8-ui.sh` — so both front-ends render identically.

---

## Components

**In this repository (`8x8_esp32`)**

| Directory                           | Role                                      | Details                                                                                                                       |
| ----------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| [`8x8_esp32/`](8x8_esp32/README.md) | **Firmware** (ESP32 sketch)               | Arduino C++ / FastLED; fetches + animates the icon. → [README](8x8_esp32/README.md)                                           |
| [`8x8_api/`](8x8_api/README.md)     | **`8x8-api` Worker** — live-state backend | Cloudflare Worker + D1; `X-Api-Key`. → [README](8x8_api/README.md)                                                            |
| [`8x8_web/`](8x8_web/README.md)     | **`8x8` Worker** — web control UI         | Cloudflare Worker (static assets + `/api/*`) behind Google Access. → [README](8x8_web/README.md), [DEPLOY](8x8_web/DEPLOY.md) |
| [`8x8_ui/`](8x8_ui/README.md)       | **Shared UI core** (renderer + view/flow) | Framework-free vanilla JS; built into `8x8_web` and pulled into `MMM-8x8`. → [README](8x8_ui/README.md)                        |
| [`8x8_autodesk/`](8x8_autodesk/)    | **Enclosure** CAD                         | Autodesk Fusion 360 `matrix_8x8 v6.f3d`                                                                                       |

**Companion repositories (cloned separately)**

| Repo                                                             | Role                                      | Details                                                                    |
| ---------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------- |
| [`8x8_icons`](https://github.com/delorty-fr/8x8_icons)           | **Icon catalog + D1 seed tooling**        | Optimizes the icons and builds the D1 `icons` seed read by `8x8-api`       |
| [`MM-SmartScreen`](https://github.com/delorty-fr/MM-SmartScreen) | **MagicMirror picker** (`MMM-8x8` module) | On-mirror UI; same `8x8_ui` core (pulled via its own `update-8x8-ui.sh`); talks to `8x8-api` |

---

## Hardware (summary)

- **MCU:** Adafruit **QT Py ESP32-S2** (2.4 GHz WiFi only).
- **Display:** 8×8 **WS2812B** 5050 flexible matrix (64 LEDs, serpentine), data on GPIO **17**, powered at 5 V.
- **Enclosure:** `8x8_autodesk/matrix_8x8 v6.f3d` (open in Fusion 360).

Full wiring, build/flash, status LEDs, and debugging are in the **[firmware README](8x8_esp32/README.md)**.

---

## Clone the repositories

Clone these next to each other (siblings), then run the install steps below:

```bash
# main repo — firmware + both Workers + the 8x8_ui shared UI (first-party, in-tree)
git clone https://github.com/delorty-fr/8x8_esp32.git 8x8_esp32

# icon catalog + D1 seed tooling (needed to seed the backend, step 1)
git clone https://github.com/delorty-fr/8x8_icons.git 8x8_icons

# the MagicMirror picker (step 5)
git clone https://github.com/delorty-fr/MM-SmartScreen.git MM-SmartScreen
```

`8x8_ui` is **not** a separate repo — it lives in-tree at the root of `8x8_esp32` (`8x8_ui/`). Edit
it there to change the web app, then (from the MM checkout) run `modules/MMM-8x8/update-8x8-ui.sh` to
pull the same UI into the mirror.

## Setup — install order

Set the pieces up in dependency order; each step links to the sub-project's own README for the exact
commands.

1. **Backend — D1 + the `8x8-api` Worker** → **[`8x8_api/README.md`](8x8_api/README.md)**.
   Create the D1 database (`esp_8x8`) and the `config` table, deploy the Worker, and set its
   `API_KEY` secret. Nothing else works until this exists — it's what the device, mirror, and web
   app all talk to.

2. **Seed the icon catalog into D1** → in the **`8x8_icons`** repo (see its `README.md`).
   There: optimize the icons, build the D1 seed, apply its `icons` schema, and import the seed into
   the same `esp_8x8` database.

3. **Web app — the `8x8` Worker** → **[`8x8_web/DEPLOY.md`](8x8_web/DEPLOY.md)**.
   Build + deploy the Worker, point its `BACKEND_API_KEY` at the `8x8-api` key, and set up
   **Cloudflare Access (Google login)**.

4. **Firmware — the device** → **[`8x8_esp32/README.md`](8x8_esp32/README.md)**.
   Set `GET_ICON_URL` + `API_KEY` in `secrets.h` to the `8x8-api` Worker, then flash.

5. **MagicMirror picker** — in the separate `MM-SmartScreen` repo:
   - the shared UI ships in-tree at `modules/MMM-8x8/vendor/8x8-ui` (plain files, committed). To
     update it after editing `8x8_ui/`, run `modules/MMM-8x8/update-8x8-ui.sh` from the MM checkout and
     commit the result in `MM-SmartScreen`;
   - in the `MMM-8x8` module's config, set its backend URL + key fields — `backendUrl` = the `8x8-api`
     Worker URL and `backendApiKey` = its `API_KEY` (the same values the device/web app use). These
     live in `config/config.js` (hardcoded), or in `config/config.env` if you drive config from the
     template (`ESP_8x8_BACKEND_URL` / `ESP_8x8_BACKEND_API_KEY`);
   - restart MagicMirror.

Once steps 1–2 are up, steps 3–5 are independent and can be done in any order.

---

## Local development / testing (no Cloudflare)

Each project has a headless test suite you can run without deploying:

```bash
cd 8x8_api && npm install && npm test     # backend Worker (D1 over node:sqlite)
cd 8x8_web && npm install && npm test     # web Worker handlers + fetch adapter
```

The shared `8x8_ui` package has its own jsdom flow test (`cd 8x8_ui && npm test`). The firmware is
built/flashed via `8x8_esp32/scripts/` (see its README).
