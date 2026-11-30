#!/usr/bin/env bash
#
# flash.sh — Compile the 8x8_esp32 sketch and upload it to the device.
#
# Prereqs: run ./8x8_esp32/scripts/setup_toolchain.sh once (ESP32 core + libraries).
#
# Usage (from anywhere; paths resolve relative to the script):
#   ./8x8_esp32/scripts/flash.sh              # auto-detect port, default S2 board
#   ./8x8_esp32/scripts/flash.sh -p PORT      # override serial port
#   ./8x8_esp32/scripts/flash.sh -b FQBN      # override board FQBN
#   ./8x8_esp32/scripts/flash.sh -c           # compile only, do not upload
#
# Env overrides (same effect as flags):
#   PORT=/dev/cu.usbmodemXXX  FQBN=esp32:esp32:adafruit_qtpy_esp32_pico  ./8x8_esp32/scripts/flash.sh

set -euo pipefail

# Resolve the sketch dir (this script lives in <sketch>/scripts/) so it works from any CWD.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKETCH="$(cd "$SCRIPT_DIR/.." && pwd)"

FQBN="${FQBN:-esp32:esp32:adafruit_qtpy_esp32s2}"   # actual board on hand (not the Pico)
PORT="${PORT:-}"
COMPILE_ONLY=0

while getopts ":p:b:ch" opt; do
  case "$opt" in
    p) PORT="$OPTARG" ;;
    b) FQBN="$OPTARG" ;;
    c) COMPILE_ONLY=1 ;;
    h) grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    \?) echo "Unknown option -$OPTARG" >&2; exit 2 ;;
    :)  echo "Option -$OPTARG requires an argument" >&2; exit 2 ;;
  esac
done

command -v arduino-cli >/dev/null 2>&1 || {
  echo "ERROR: arduino-cli not found. Run ./scripts/setup_toolchain.sh first." >&2
  exit 1
}

echo "==> Compiling $SKETCH"
echo "    FQBN: $FQBN"
arduino-cli compile --fqbn "$FQBN" "$SKETCH"

if [ "$COMPILE_ONLY" -eq 1 ]; then
  echo "==> Compile-only mode; skipping upload."
  exit 0
fi

# Auto-detect the port if not supplied. To avoid flashing the wrong device, prefer the
# port whose detected board identity matches $FQBN, and refuse to guess when ambiguous.
if [ -z "$PORT" ]; then
  listing="$(arduino-cli board list 2>/dev/null || true)"

  # (1) Ports arduino-cli positively identified as our target board.
  matched="$(printf '%s\n' "$listing" | awk -v f="$FQBN" 'index($0, f){print $1}')"
  matched_n="$(printf '%s\n' "$matched" | grep -c . || true)"

  if [ "$matched_n" -eq 1 ]; then
    PORT="$matched"
    echo "==> Auto-detected $FQBN at $PORT"
  elif [ "$matched_n" -gt 1 ]; then
    echo "ERROR: multiple boards match $FQBN. Pick one with -p PORT:" >&2
    printf '  %s\n' $matched >&2
    exit 1
  else
    # (2) No identity match: fall back to USB serial ports, but only if unambiguous.
    usb="$(printf '%s\n' "$listing" | awk '/\(USB\)/{print $1}')"
    usb_n="$(printf '%s\n' "$usb" | grep -c . || true)"
    if [ "$usb_n" -eq 1 ]; then
      PORT="$usb"
      echo "WARNING: could not confirm this is a $FQBN; using the only USB serial port:" >&2
      echo "         $PORT  (pass -p to be explicit)" >&2
    elif [ "$usb_n" -eq 0 ]; then
      echo "ERROR: no USB serial device detected. Plug in the board or pass -p PORT." >&2
      exit 1
    else
      echo "ERROR: $usb_n USB serial devices found and none identified as $FQBN." >&2
      echo "       Refusing to guess — pick one with -p PORT:" >&2
      printf '%s\n' "$listing" >&2
      exit 1
    fi
  fi
fi

echo "==> Uploading to $PORT (board: $FQBN)"
arduino-cli upload --fqbn "$FQBN" -p "$PORT" "$SKETCH"

echo "==> Done. To watch serial logs (note: ESP32-S2 USB-CDC needs DTR asserted):"
echo "      arduino-cli monitor -p $PORT -c baudrate=9600"
