# 8x8_esp32

A recreational **8×8 RGB LED matrix display** powered by an ESP32. It shows a small
pixel-art "icon" (emoji-style) that is fetched over WiFi from a cloud backend, so the
displayed image can be changed remotely without touching the device.

The ESP32 polls an **AWS Lambda** endpoint (behind API Gateway) every 30 seconds; the
Lambda returns the current icon's pixel data from **DynamoDB**, and the firmware renders
it on the matrix. Two pixels double as status indicators (WiFi + cloud), so the device
tells you at a glance whether it's healthy.

---

## Architecture

```
  [ client / phone ] ──POST icon──▶ [ API Gateway ] ──▶ [ Lambda: 8x8_lambda ] ──▶ [ DynamoDB ]
                                           ▲                                          8x8_config
  [ ESP32 + LED matrix ] ──GET ?key=esp────┘                                          8x8_icons
         (polls every 30s, renders space-separated hex pixels)
```

| Directory       | Role                   | Stack                                   |
|-----------------|------------------------|-----------------------------------------|
| `8x8_esp32/`    | Firmware               | Arduino C++, FastLED, ArduinoJson       |
| `8x8_lambda/`   | Cloud backend          | Node.js, AWS SDK v2, DynamoDB           |
| `8x8_autodesk/` | Physical enclosure CAD | Autodesk Fusion 360 (`.f3d`)            |
| `8x8_esp32/scripts/` | Build/flash helpers | Bash + arduino-cli                   |

---

## Hardware

- **MCU:** Adafruit **QT Py ESP32-S2**
  (the project was originally described for a QT Py ESP32 Pico, but the shipped unit is an
  **S2** — confirm yours with `arduino-cli board list`; the S2 is **2.4 GHz WiFi only**).
- **Display:** 8×8 RGB **WS2812B** 5050 flexible LED matrix (64 LEDs, serpentine wiring).
- **Wiring:** matrix data line → GPIO **17** (`WORD_LEDS_PIN`). Power the matrix at 5 V;
  the firmware caps draw at 5 V / 200 mA via FastLED.
- **Enclosure:** `8x8_autodesk/matrix_8x8 v6.f3d` (open in Fusion 360).

---

## Development environment setup

Requires [`arduino-cli`](https://arduino.github.io/arduino-cli/) (macOS: `brew install arduino-cli`).

```bash
# 1. Install the ESP32 core + libraries (FastLED, ArduinoJson). One-time, idempotent.
./8x8_esp32/scripts/setup_toolchain.sh

# 2. Configure secrets — see "Configuration" below.

# 3. Compile + flash (auto-detects the USB serial port).
./8x8_esp32/scripts/flash.sh
```

---

## Flashing the device

The helper scripts live in `8x8_esp32/scripts/` and resolve paths relative to themselves, so
you can run them from anywhere in the repo.

```bash
# Compile + upload, auto-detecting the first USB serial port:
./8x8_esp32/scripts/flash.sh

# Useful options:
./8x8_esp32/scripts/flash.sh -c            # compile only (no upload)
./8x8_esp32/scripts/flash.sh -p /dev/cu.usbmodem101   # pick the serial port
./8x8_esp32/scripts/flash.sh -b FQBN       # override the board
./8x8_esp32/scripts/flash.sh -h            # help
```

Board FQBN used by default: `esp32:esp32:adafruit_qtpy_esp32s2`. Find your port with
`arduino-cli board list`.

Prefer a GUI? You can also open `8x8_esp32/8x8_esp32.ino` in the **Arduino IDE**, select the
QT Py ESP32-S2 board and the right port, and click Upload.

### Reading serial logs (ESP32-S2 gotcha)

The S2 uses **native USB-CDC**, which only streams once **DTR is asserted** — plain
`arduino-cli monitor` can appear silent. Use any serial tool that raises DTR at **9600 baud**
(e.g. the Arduino IDE Serial Monitor, or a pyserial reader with `dtr=True`). On boot the
firmware prints a build-timestamp banner so you can confirm which build is actually running.

---

## Configuration

Credentials live in **`8x8_esp32/secrets.h`**, which is **gitignored** so your real values are
never committed. The sketch `#include`s it.

```bash
# Create your local secrets file from the template:
cp 8x8_esp32/secrets.h.example 8x8_esp32/secrets.h
# then edit 8x8_esp32/secrets.h and fill in the four values.
```

`secrets.h` defines:

```cpp
const char*  ssid           = "YOUR_WIFI_SSID";      // 2.4 GHz network only
const char*  password       = "YOUR_WIFI_PASSWORD";
const String LAMBDA_API_KEY = "YOUR_API_GATEWAY_KEY";
const String GET_ICON_URL   = "https://XXXXX.execute-api.us-west-2.amazonaws.com/default/8x8_lambda?key=esp";
```

Notes:
- **`ssid` must be a 2.4 GHz network** — the ESP32-S2 cannot see 5 GHz SSIDs. SSIDs are
  case-sensitive.
- **`GET_ICON_URL` must end with `?key=esp`.** Without it the Lambda returns raw JSON instead
  of the space-separated hex string the firmware parses, and the icon won't render.
- These are C strings: escape any `\` as `\\` and any `"` as `\"`.

> ⚠️ Only `secrets.h.example` (placeholders) is committed. Your real `secrets.h` is ignored by
> git — keep it that way; never force-add it.

---

## Where to find the config values in AWS

Everything lives in the **US West (Oregon) / `us-west-2`** region — set the console region
selector there first, or the resources won't appear.

| What you need        | AWS resource                                   | Where in the console                                                                 |
|----------------------|------------------------------------------------|--------------------------------------------------------------------------------------|
| `GET_ICON_URL`       | API Gateway API **`8x8_lambda-API`**           | API Gateway → `8x8_lambda-API` → **Stages** → `default` → **Invoke URL**, then append the resource path **`/8x8_lambda`** and **`?key=esp`** |
| `LAMBDA_API_KEY`     | API key **`8x8_LAMBDA_API_KEY`**               | API Gateway → **API keys** → `8x8_LAMBDA_API_KEY` → **Show**                          |
| Backend function     | Lambda **`8x8_lambda`**                         | Lambda → Functions → `8x8_lambda`                                                    |
| Icon / config data   | DynamoDB tables `8x8_config`, `8x8_icons`       | DynamoDB → Tables                                                                     |

Resulting URL shape:

```
https://<api-id>.execute-api.us-west-2.amazonaws.com/default/8x8_lambda?key=esp
```

You can verify the endpoint before flashing:

```bash
curl -H "X-Api-Key: <LAMBDA_API_KEY>" \
  "https://<api-id>.execute-api.us-west-2.amazonaws.com/default/8x8_lambda?key=esp"
# → a space-separated list of 64 hex colors (e.g. "10caf4 10caf4 4a2828 ...")
```

---

## LED status & debugging

The device is designed to be debugged **by eye**. Two pixels (0 and 1) show status during
**init and errors**. When everything is healthy, the fetched icon is drawn across the whole
panel — including pixels 0 and 1 — so the status dots are only visible while something is
wrong or still starting up:

| Pixel | Indicator | 🔵 Blue | 🟢 Green | 🔴 Red |
|-------|-----------|---------|----------|--------|
| **0** | WiFi      | initializing / connecting | connected | dropped after connecting |
| **1** | AWS fetch | initializing (no fetch yet) | last request OK | last request failed |

**Boot indicator:** on every power-up/reset the whole panel does a **blue flash**
(blank → blue → blank) before status comes up. WS2812B LEDs latch their last color across a
reset, so this flash is how you confirm the board actually rebooted.

**Reading the two pixels at a glance:**

| Pixel 0 (WiFi) | Pixel 1 (AWS) | Meaning |
|----------------|----------------|---------|
| 🔵 blue | 🔵 blue | Booting / connecting. **Stuck here = WiFi not connecting** — check SSID/password (serial `disconnect reason`) |
| 🟢 green | 🔵 blue | WiFi connected; first fetch not done yet |
| 🟢 green | 🔴 red | WiFi OK but Lambda fetch failing — check URL / API key / `?key=esp` |
| 🟢 green | 🟢 green | Healthy — icon is rendering |

For the precise cause, read the serial log at **9600 baud** (DTR asserted). The firmware prints:
- a build-timestamp banner at boot,
- `[WiFi] disconnect reason=<n>` on WiFi failures (e.g. 201 = AP not found, 15/2/202 = auth),
- `displayIcon - error code: <n>` plus the response body on HTTP failures.

See the [Troubleshooting](#troubleshooting) table for the full mapping.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|-------------|-----|
| Pixel 0 stays **red**, serial prints endless dots | WiFi not connecting | Check serial `[WiFi] disconnect reason`: **201** = SSID not found (typo or 5 GHz); **2/15/202** = wrong password |
| Pixel 1 **red**, serial `error code: -1` | Can't reach endpoint | Empty/rong `GET_ICON_URL`, or HTTPS without a secure client (firmware uses `WiFiClientSecure::setInsecure()`) |
| Pixel 1 **red**, `error code: 403` | API key rejected | Wrong `LAMBDA_API_KEY`, or key not linked to the stage's usage plan |
| Icon renders as garbage | Wrong payload format | Ensure `GET_ICON_URL` ends with `?key=esp` |
| Serial shows nothing | S2 USB-CDC needs DTR | Use a monitor that asserts DTR at 9600 baud |

---

## License

MIT © 2024 Yoann Delort — see [LICENSE](LICENSE).
