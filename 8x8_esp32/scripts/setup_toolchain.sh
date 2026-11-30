#!/usr/bin/env bash
#
# setup_toolchain.sh — Install everything needed to compile & flash the 8x8_esp32 firmware.
#
# Installs (via arduino-cli):
#   - the ESP32 board core (esp32:esp32)
#   - the FastLED and ArduinoJson libraries
#
# Safe to re-run: arduino-cli skips anything already installed/up to date.
#
# Usage:
#   ./8x8_esp32/scripts/setup_toolchain.sh
#
# After this succeeds, fill in the secrets in 8x8_esp32/8x8_esp32.ino (the ssid,
# password, LAMBDA_API_KEY, GET_ICON_URL constants), then run flash.sh.

set -euo pipefail

ESP32_INDEX_URL="https://raw.githubusercontent.com/espressif/arduino-esp32/gh-pages/package_esp32_index.json"
FQBN="esp32:esp32:adafruit_qtpy_esp32s2"   # Adafruit QT Py ESP32-S2 (actual board)

echo "==> Checking for arduino-cli..."
if ! command -v arduino-cli >/dev/null 2>&1; then
  echo "ERROR: arduino-cli not found." >&2
  echo "Install it with:  brew install arduino-cli" >&2
  exit 1
fi
echo "    found: $(arduino-cli version)"

echo "==> Updating package index (incl. ESP32)..."
arduino-cli core update-index --additional-urls "$ESP32_INDEX_URL"

echo "==> Installing ESP32 core (esp32:esp32)..."
arduino-cli core install esp32:esp32 --additional-urls "$ESP32_INDEX_URL"

echo "==> Installing libraries (FastLED, ArduinoJson)..."
arduino-cli lib install "FastLED" "ArduinoJson"

echo "==> Verifying board definition is available..."
if arduino-cli board listall 2>/dev/null | grep -q "adafruit_qtpy_esp32s2"; then
  echo "    OK: $FQBN"
else
  echo "WARNING: board '$FQBN' not listed — check the ESP32 core install." >&2
fi

cat <<EOF

==> Toolchain ready.

Next steps:
  1. Edit 8x8_esp32/8x8_esp32.ino: set ssid, password, LAMBDA_API_KEY, and
     GET_ICON_URL (URL must end with ?key=esp).
  2. Compile + flash (auto-detects the port):
       ./8x8_esp32/scripts/flash.sh
  3. Watch serial logs (S2 USB-CDC needs DTR asserted) at 9600 baud.
EOF
