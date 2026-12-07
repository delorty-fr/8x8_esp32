# 8x8_ui

Shared control UI for the WiFi **8x8 RGB LED matrix** — the paginated/searchable icon browser,
current-icon preview, select → set flow, and the schedule/brightness popup. First-party source of truth
in the `8x8_esp32` monorepo, consumed by two hosts:

- **`8x8_web`** — the standalone, mobile-first web app (Cloudflare, behind Google login). Its
  `scripts/build.mjs` copies this package into `public/vendor/`.
- **`MMM-8x8`** — the MagicMirror module (runs on the mirror's screen). Gets a committed copy under
  `modules/MMM-8x8/vendor/8x8-ui`, refreshed on demand by running `update-8x8-ui.sh` from the MM side.

The UI is framework-free vanilla JS, loaded as classic `<script>`s (no bundler) so both hosts can
use it as-is. It renders identically in both; the hosts differ **only** in a small injected
**adapter** that talks to the backend (MagicMirror sockets vs. HTTP `fetch`).

## Layout

```
src/renderer.js   window.ESP8x8.renderer   — pixel→color + 8x8 LED-grid build/paint (pure)
src/app.js        window.ESP8x8.createApp  — the whole view + flow
styles/8x8.css    panel/grid/controls styles (+ a responsive layer for phones)
styles/material-symbols.css, styles/spinkit.css
assets/fonts/     vendored Material Symbols woff2 (offline icons)
dev/              local dev harness (standalone.html + mock adapter + sample icons + smoke test)
```

## Using it from a host

Load the scripts + styles, then mount into a container with your adapter:

```html
<link rel="stylesheet" href="8x8_ui/styles/material-symbols.css">
<link rel="stylesheet" href="8x8_ui/styles/8x8.css">
<link rel="stylesheet" href="8x8_ui/styles/spinkit.css">
<script src="8x8_ui/src/renderer.js"></script>
<script src="8x8_ui/src/app.js"></script>
<script>
  const app = ESP8x8.createApp(document.getElementById('root'), api, { iconsPerPage: 20 });
  // app.destroy() tears it down (clears timers + listeners).
</script>
```

In MagicMirror, list the same files in the module's `getScripts()` / `getStyles()` and call
`ESP8x8.createApp(...)` from `getDom()`.

## The `api` adapter contract

Every method returns a `Promise`. The UI never touches the network itself.

| Method | Resolves with |
|--------|---------------|
| `getCategories()` | `string[]` — category names (display order) |
| `getCategoryDetails(category)` | `{ iconsCount }` — total in the category (for pagination) |
| `getCategoryIcons(category, startIndex, endIndex)` | `Icon[]` — that inclusive slice |
| `search(query, category, startIndex, endIndex)` | `{ iconsCount, icons }` — matches; `category` may be `null` (all) |
| `getCurrentIcon()` | `Icon & { poweredOff:boolean, brightness:0\|1\|2\|3 }` (`poweredOff` ⇔ `brightness === 0`) |
| `setIcon(name)` | anything (resolve = success) |
| `setBrightness(level)` | anything (`level` is 0–3; **0 = off** — folds in the old power toggle) |

A rejected promise shows the error state (re-enables controls for a retry).

```
Icon = { name, isAnimation, body: { icons: [ /* 8x8 frames */ ], delays: [] }, ... }
```
A pixel is `null` (off), a `"rrggbb"` hex string, **or** a legacy `[r,g,b,a]` float quad 0..1
(off when alpha ≤ 0) — the renderer handles all three.

`options`: `{ iconsPerPage = 20, log = () => {} }`.

## Develop / verify locally

```
npm install          # jsdom (for the smoke test) only
npm test             # headless flow test: load → grid → paginate → search → select → set → schedule → brightness (incl. off)
open dev/standalone.html   # eyeball it (mock backend; "Toggle phone width" checks the responsive layer)
```

MIT Licensed
