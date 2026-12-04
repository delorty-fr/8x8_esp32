# 8x8_esp32 — firmware (ESP32 sketch)

The on-device firmware for the WiFi **8x8 RGB LED matrix**. It connects to WiFi, polls the cloud
backend for the *current icon*, decodes a compact per-frame payload, and animates it on the panel —
re-checking every ~30 s and swapping only when the icon actually changes.

The backend is the Cloudflare **`8x8-api` Worker** (`../8x8_api/`). The device talks to it over
HTTPS with an `X-Api-Key` header; the backend URL + key live entirely in `secrets.h`.

## Hardware

- **Board:** Adafruit **QT Py ESP32-S2** (originally prototyped on a QT Py ESP32 "Pico", but the
  shipped unit is the S2 — confirm yours with `arduino-cli board list`). 2.4 GHz WiFi only.
- **Panel:** 8×8 WS2812B (5050) flexible RGB matrix, 64 LEDs, color order **GRB**.
- **Wiring:** matrix data in on **GPIO 17** (`WORD_LEDS_PIN`). Power the panel at 5 V; the firmware
  caps draw via FastLED's power limiter (default 200 mA, overridden per-fetch by the brightness level).
- **Status pixels:** pixels **0** (WiFi) and **1** (backend fetch) double as status indicators —
  see [LED status & debugging](#led-status--debugging).

## What's in this folder

```
8x8_esp32.ino      the sketch (WiFi, FastLED, HTTPS fetch, stream decode, 2-task animation model)
secrets.h.example  template for credentials — copy to secrets.h and fill in (secrets.h is gitignored)
secrets.h          your real credentials (gitignored; never committed)
scripts/setup_toolchain.sh   installs the ESP32 Arduino core + libraries (FastLED, etc.)
scripts/flash.sh             compile + upload (auto-detects the port by board identity)
```

## 1. Credentials — `secrets.h`

Copy the template and fill in your values:

```bash
cp secrets.h.example secrets.h
```

```cpp
const char*  ssid            = "YOUR_WIFI_SSID";        // 2.4 GHz only
const char*  password        = "YOUR_WIFI_PASSWORD";
const String API_KEY         = "YOUR_API_KEY";         // sent as the X-Api-Key header
const String GET_ICON_URL    = "https://8x8-api.<account>.workers.dev/?current=esp";  // MUST end with /?current=esp (slash before the query)
```

- `GET_ICON_URL` points at the **`8x8-api` Worker** and **must end with `/?current=esp`** — keep the
  **slash before the query** (`HTTPClient` needs a path, or the request fails with `http -1`). That's
  the compact device-payload route. The firmware also derives a base URL (query stripped) for its cheap
  "current ref" change-check. HTTPS is required (it uses `WiFiClientSecure`).
- `API_KEY` is the backend's API key — the **same key** the web app and mirror use; see
  [`../8x8_api/README.md`](../8x8_api/README.md) (Deploy → "set the key").
- `secrets.h.example` ships with a placeholder URL — replace it with your actual
  `8x8-api.<account>.workers.dev` Worker URL (keep the `?current=esp` suffix).

## 2. Toolchain, build & flash

Install the toolchain once (ESP32 Arduino core + libraries), then compile + upload:

```bash
./scripts/setup_toolchain.sh          # one-time: ESP32 core + FastLED, etc.
./scripts/flash.sh                    # compile + upload (auto-detects the port)
```

`flash.sh` flags: `-c` compile-only, `-p PORT` force a serial port, `-b FQBN` override the board.
The real board's FQBN is **`esp32:esp32:adafruit_qtpy_esp32s2`**. You can also open `8x8_esp32.ino`
in the Arduino IDE. (This is **not** a PlatformIO project.)

## How it talks to the backend

- **Change-detection loop:** every `REFRESH_MS` (30 s) it GETs the base URL (no query) — a few bytes —
  and compares to the last-seen ref; it only downloads the full icon when the ref changed.
- **Icon fetch:** HTTPS GET `GET_ICON_URL` (`?current=esp`) with `X-Api-Key`, retried up to
  `FETCH_ATTEMPTS` times (the first request right after associating often fails on DNS/TLS). The
  response is a **compact text payload**, streamed and decoded line-by-line (bounded memory):
  ```
  <maxMilliamps>\n<frameCount>\n<delaysCSV>\n<64 hex tokens>\n<64 hex tokens>…   (≤120 frames)
  ```
  Line 1 sets the LED power budget; each frame line is 64 `rrggbb` tokens filled **linearly** (the
  serpentine mapping is applied server-side).
- **Two-task model:** a FreeRTOS `animationTask` is the only code that touches FastLED (draws frames +
  per-frame delays); `loop()` does the network checks. A mutex guards the frame buffers, so network
  I/O never freezes playback.
- **TLS:** `WiFiClientSecure` + `setInsecure()` (the device has no CA bundle; any valid cert is
  accepted), so the backend must be HTTPS — which `*.workers.dev` is.

## Key constants (top of `8x8_esp32.ino`)

| Constant | Value | Meaning |
|---|---|---|
| `WORD_LEDS_PIN` | 17 | matrix data pin |
| `NUM_LEDS` | 64 | 8×8 |
| `MAX_FRAMES` | 120 | animation-frame cap (matches the backend's `ESP_FRAME_CAP`) |
| `MAX_POWER_MA` | 200 | default LED power budget @ 5 V (overridden per-fetch by brightness) |
| `DEFAULT_FRAME_MS` | 100 | per-frame delay when the icon specifies none |
| `REFRESH_MS` | 30000 | how often to re-check the current icon |
| `FETCH_ATTEMPTS` / `FETCH_RETRY_MS` | 3 / 1500 | retries per fetch, and the gap between them |

## LED status & debugging

Two pixels double as status indicators during init and on errors. **On a successful fetch the full
icon is drawn over them**, so you only see status colours while connecting or when something is
wrong. Convention: **Blue = initializing, Green = OK, Red = failed.** At boot the whole panel flashes
blue (the WS2812B latch colour) so a reset is visibly confirmed.

| Pixel | Role | Blue | Green | Red |
|-------|------|------|-------|-----|
| **0** (`WIFI_STATUS_LED`) | WiFi link | connecting | connected | dropped |
| **1** (`BACKEND_STATUS_LED`)  | backend fetch | nothing fetched yet | last fetch OK | last fetch failed |

The setup connect loop **blocks while pixel 0 is blue**, so a stuck-blue WiFi pixel means it can't
associate (wrong credentials, or a 5 GHz-only network — the S2 is 2.4 GHz only).

### Serial logs (S2 gotcha)

`arduino-cli monitor` stays **silent** on the S2 — the native USB-CDC only streams once **DTR** is
asserted. Use a pyserial reader that sets `dtr=True` at **9600** baud. You'll see:

- a **build-stamp banner** at boot (confirms the new flash is running),
- `[WiFi] disconnect reason=<n>` on WiFi trouble,
- `fetchIcon - frames=N freeHeap≈… (attempt k)` on each icon fetch (frame count + free heap).

### Common cases

| Symptom | Likely cause / fix |
|---------|--------------------|
| Pixel 0 stuck **blue** | Can't join WiFi — wrong SSID/password, or a 5 GHz-only SSID. Check `[WiFi] disconnect reason=<n>`. |
| Pixel 1 **red** | Fetch failing — wrong `GET_ICON_URL`/`API_KEY`, or the backend rejected the key (`403`). Verify: `curl -H "X-Api-Key: <key>" "<GET_ICON_URL>"`. |
| Pixel 1 red, serial shows `frames=0` or very low `freeHeap` | Payload/parse or memory issue — confirm the backend returns the compact `?current=esp` text payload. |
| Panel never shows the boot blue flash | Flash/upload didn't take — re-run `./scripts/flash.sh`, confirm the port/FQBN. |
| No serial output at all | Use the DTR-asserting pyserial reader at 9600 (above); `arduino-cli monitor` won't work on the S2. |
