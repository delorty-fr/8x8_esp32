#include <WiFi.h>
#include <WiFiProv.h>
#include <FastLED.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <time.h>

#define WORD_LEDS_PIN 17
#define MATRIX_WIDTH  8
#define MATRIX_HEIGHT 8
#define NUM_LEDS      MATRIX_WIDTH*MATRIX_HEIGHT

#define WIFI_STATUS_LED     0   // pixel index: WiFi connection status
#define BACKEND_STATUS_LED  1   // pixel index: backend fetch status

#define MAX_POWER_MA     200    // default LED power budget (mA @ 5V); brightness overrides it per-fetch
#define MAX_FRAMES       120    // hard cap on animation frames (matches backend ESP_FRAME_CAP)
                                // storage = MAX_FRAMES * 192 B; competes with TLS heap at fetch time
#define DEFAULT_FRAME_MS 100    // per-frame delay when the icon has none
#define REFRESH_MS       60000  // how often to re-check the current config/icon ref
#define FETCH_ATTEMPTS   10     // retries per fetch (first request after connect often fails)
#define FETCH_RETRY_MS   1500   // delay between fetch attempts
#define FAIL_RETRY_MS    5000   // wait before retrying loop() after a failed fetch

CRGB _leds[NUM_LEDS];

// State of the two dedicated status pixels (red = problem, green = ok, blue = init).
CRGB _wifiStatus = CRGB::Black;
CRGB _backendStatus  = CRGB::Black;

// Decoded animation: each frame is a full physical LED buffer, played for _frameDelays[i] ms.
CRGB     _frames[MAX_FRAMES][NUM_LEDS];
uint16_t _frameDelays[MAX_FRAMES];
uint8_t  _frameCount = 0;
String   _lastRef;              // last seen icon ref; skip re-download while unchanged
SemaphoreHandle_t _frameMutex = NULL;   // guards the frame buffers across the two tasks

// Fallback timezone (POSIX TZ rule) used at boot and if the server sends none/an invalid one. The
// ACTIVE timezone is delivered per-install in the device payload (line 3) from the D1 config and
// applied at runtime by applyTimezone(), so moving zones needs no reflash — this constant only has to
// be a sane default. The device's NTP clock is set to this zone via configTzTime(), so getLocalTime()
// returns LOCAL wall-clock time with DST handled automatically and the wake/sleep window below is
// evaluated in local time, not UTC. Default = America/New_York: EST (UTC-5) / EDT (UTC-4).
#define DEVICE_TZ "EST5EDT,M3.2.0,M11.1.0"
char _tz[64] = DEVICE_TZ;   // active POSIX TZ; updated from the payload. See applyTimezone() re: locking.

// Daily on/off window (minutes of local day 0..1439, interpreted in the active timezone). The panel
// is lit only when powered on AND between _wakeMin and _sleepMin; power is the master gate, so when
// _powerOn is false the panel stays dark regardless of the schedule. All three are delivered in the
// device payload (line 2); defaults match the backend. Guarded by _frameMutex.
int  _wakeMin  = 480;    // 08:00
int  _sleepMin = 1320;   // 22:00
bool _powerOn  = true;

// How often loop() re-checks the current config/icon ref, in minutes (1..60). Delivered in the device
// payload (line 2, 4th field); defaults to REFRESH_MS when absent/out of range (older payload).
int  _refreshMin = REFRESH_MS / 60000;

// WiFi + backend credentials live in secrets.h (gitignored).
// Copy secrets.h.example to secrets.h and fill in your values.
#include "secrets.h"

void setAllLEDs(CRGB c, CRGB* strip, uint16_t numLeds) {
  for (uint16_t i = 0; i < numLeds; ++i) {
      strip[i] = c;
  }
  FastLED.show();
}

// Draw both status pixels and push. Only the animation task (and setup, before that task starts)
// may touch FastLED, so the status SETTERS only update state — rendering happens in the task.
void showStatusLEDs() {
  _leds[WIFI_STATUS_LED] = _wifiStatus;
  _leds[BACKEND_STATUS_LED]  = _backendStatus;
  FastLED.show();
}

void setWifiStatus(CRGB c) { _wifiStatus = c; }
void setBackendStatus(CRGB c)  { _backendStatus  = c; }

// RAII wrapper for HTTPClient
class HTTPClientWrapper {
  private:
    HTTPClient& _http;
  public:
    HTTPClientWrapper(HTTPClient& http) : _http(http) {};
    ~HTTPClientWrapper() {
      _http.end();
    };
};

// Apply a POSIX TZ string (from the payload) to the clock so getLocalTime() reports local wall-clock
// time with DST. No-op unless it actually changed, so tzset() — which rewrites the libc global tz
// state that the animation task's getLocalTime() reads — runs at most once per real change (basically
// once, just after boot), keeping the unsynchronized read race to a single, self-correcting tick.
// Rejects empty/over-long strings, keeping the current zone.
void applyTimezone(const char* tz) {
  if (tz == NULL) return;
  size_t n = strlen(tz);
  if (n == 0 || n >= sizeof(_tz)) return;   // empty or too long -> keep current zone
  if (strcmp(tz, _tz) == 0) return;         // unchanged -> nothing to do
  strncpy(_tz, tz, sizeof(_tz) - 1);
  _tz[sizeof(_tz) - 1] = '\0';
  setenv("TZ", _tz, 1);
  tzset();
  Serial.printf("applyTimezone - TZ=%s\n", _tz);
}

// True if `now` (minutes of local day) is inside the [wake, sleep) on-window. Handles an overnight
// window (wake > sleep, e.g. on 22:00..08:00) and a 24h-on config (wake == sleep -> always on).
bool isAwake(int now, int wake, int sleep) {
  if (wake == sleep) return true;
  if (wake < sleep)  return now >= wake && now < sleep;
  return now >= wake || now < sleep;     // window spans midnight
}

// Animation task: continuously plays the in-memory frames (or the status pixels when no icon is
// loaded yet). Runs independently of the network so a blocking config check never freezes playback.
// Higher priority than loop(), but sleeps between frames, so it doesn't starve the network task.
void animationTask(void* param) {
  uint8_t f = 0;
  bool asleep = false;             // cached schedule decision
  uint32_t lastSchedCheck = 0;     // millis() of the last clock read (0 = never)
  for (;;) {
    uint16_t waitMs;

    // Refresh the display decision ~once per second (cheap; avoids reading the clock every frame).
    // Power is the master gate: when off, the panel is dark regardless of the schedule. Otherwise
    // the wake/sleep window applies. Fail OPEN on the schedule: getLocalTime() with a 0 ms timeout
    // returns false until NTP has synced, in which case we keep the panel lit (if powered on) so it
    // is never stuck dark on a time-sync failure.
    uint32_t nowMs = millis();
    if (lastSchedCheck == 0 || nowMs - lastSchedCheck >= 1000) {
      lastSchedCheck = nowMs;
      if (!_powerOn) {
        asleep = true;
      } else {
        struct tm tmNow;
        asleep = getLocalTime(&tmNow, 0)
                   ? !isAwake(tmNow.tm_hour * 60 + tmNow.tm_min, _wakeMin, _sleepMin)
                   : false;
      }
    }

    // Powered off or outside the on-window: blank the whole panel (status pixels included) dark.
    if (asleep) {
      fill_solid(_leds, NUM_LEDS, CRGB::Black);
      FastLED.show();
      vTaskDelay(pdMS_TO_TICKS(1000));
      continue;
    }

    xSemaphoreTake(_frameMutex, portMAX_DELAY);
    if (_frameCount == 0) {
      _leds[WIFI_STATUS_LED] = _wifiStatus;
      _leds[BACKEND_STATUS_LED]  = _backendStatus;
      FastLED.show();
      waitMs = 100;
    } else {
      if (f >= _frameCount) f = 0;
      for (uint16_t i = 0; i < NUM_LEDS; i++) _leds[i] = _frames[f][i];
      FastLED.show();
      waitMs = _frameDelays[f];
      f++;
    }
    xSemaphoreGive(_frameMutex);
    vTaskDelay(pdMS_TO_TICKS(waitMs));
  }
}

// Parse the compact device payload by STREAMING it line-by-line, so memory stays bounded
// regardless of frame count (peak ≈ one ~520-byte line buffer + the decoded frame storage).
// The serpentine mapping is applied server-side, so LEDs fill linearly. Format:
//   <maxMilliamps>\n<wakeMin>,<sleepMin>,<powerOn>,<refreshMin>\n<tz>\n<nFrames>\n<delay0,delay1,...>\n<64 hex>\n...
// Returns true on success.
bool parseIconStream(Stream& s) {
  s.setTimeout(5000);                 // wait up to 5s per line (slow TLS bursts)
  char lineBuf[600];                  // a 64-token hex line is ~511 bytes

  int len = s.readBytesUntil('\n', lineBuf, sizeof(lineBuf) - 1);
  lineBuf[len] = '\0';
  int mA = atoi(lineBuf);             // brightness = max LED power budget in mA (server-resolved).
  if (mA < 1) mA = MAX_POWER_MA;      // tolerate a missing/odd header -> default safe budget.
  if (mA > MAX_POWER_MA) mA = MAX_POWER_MA;   // safety ceiling, never exceed the USB budget.
  // Dim via the power limiter, NOT setBrightness: on a 64-LED panel the power cap always dominates
  // and cancels setBrightness out. A smaller budget => FastLED scales the whole panel down at show().
  // "Off" arrives as a blank (all-black) frame from the server, so 0 mA is not a case here.
  FastLED.setMaxPowerInVoltsAndMilliamps(5, mA);   // applied by the animation task at the next show()

  // Line 2: "<wakeMin>,<sleepMin>,<powerOn>,<refreshMin>" — the daily on/off window (minutes of local
  // day) + master power gate + re-check interval (minutes). Ignore malformed values so a bad payload
  // can't brick the schedule; powerOn defaults on and refreshMin keeps its current value if the field
  // is absent (older payload). The animation task reads _wakeMin/_sleepMin/_powerOn; loop() reads
  // _refreshMin.
  len = s.readBytesUntil('\n', lineBuf, sizeof(lineBuf) - 1);
  lineBuf[len] = '\0';
  {
    int w = -1, sl = -1, pw = 1, rf = -1;
    int got = sscanf(lineBuf, "%d,%d,%d,%d", &w, &sl, &pw, &rf);
    if (got >= 2) {
      if (w  >= 0 && w  <= 1439) _wakeMin  = w;
      if (sl >= 0 && sl <= 1439) _sleepMin = sl;
    }
    if (got >= 3) _powerOn = (pw != 0);
    if (got >= 4 && rf >= 1 && rf <= 60) _refreshMin = rf;
  }

  // Line 3: timezone (POSIX TZ rule). Applied to the clock so the schedule is evaluated in local time;
  // a blank/over-long value leaves the current zone (the DEVICE_TZ boot default) in place.
  len = s.readBytesUntil('\n', lineBuf, sizeof(lineBuf) - 1);
  lineBuf[len] = '\0';
  applyTimezone(lineBuf);

  len = s.readBytesUntil('\n', lineBuf, sizeof(lineBuf) - 1);
  lineBuf[len] = '\0';
  int n = atoi(lineBuf);              // frame count
  if (n <= 0) return false;
  if (n > MAX_FRAMES) n = MAX_FRAMES;

  len = s.readBytesUntil('\n', lineBuf, sizeof(lineBuf) - 1);
  lineBuf[len] = '\0';                // delays CSV
  for (uint8_t f = 0; f < n; f++) _frameDelays[f] = DEFAULT_FRAME_MS;
  {
    char* saveD; uint8_t di = 0;
    for (char* d = strtok_r(lineBuf, ",", &saveD); d != NULL && di < n; d = strtok_r(NULL, ",", &saveD)) {
      long v = atol(d);
      if (v > 0) _frameDelays[di] = (uint16_t)v;
      di++;
    }
  }

  // Decode all n frames IN PLACE. The whole parse runs under _frameMutex (the animation task is
  // frozen during the swap), so a partially-written buffer is never rendered. A TLS burst on this
  // device often truncates the stream mid-download; treat that as a failure (don't commit) so
  // fetchIcon()'s retry loop re-downloads, instead of sticking a half/partial animation on screen.
  uint8_t f = 0;
  for (; f < n; f++) {
    len = s.readBytesUntil('\n', lineBuf, sizeof(lineBuf) - 1);  // 64 space-separated hex tokens
    if (len <= 0) break;                                         // stream cut between frames
    lineBuf[len] = '\0';
    fill_solid(_frames[f], NUM_LEDS, CRGB::Black);
    char* saveTok; uint16_t i = 0;
    for (char* tok = strtok_r(lineBuf, " ", &saveTok); tok != NULL && i < NUM_LEDS;
         tok = strtok_r(NULL, " ", &saveTok)) {
      _frames[f][i++] = CRGB((uint32_t) strtoul(tok, NULL, 16));
    }
    if (i < NUM_LEDS) break;   // stream cut mid-line -> short frame; abandon, don't commit it
  }

  // Require the COMPLETE payload. On a truncated download the old frames are already clobbered, so
  // zero the count (show status pixels, backend pixel goes red) and let fetchIcon() retry/recover
  // rather than leave a corrupted animation playing until the next icon change.
  if (f != n) {
    _frameCount = 0;
    return false;
  }
  _frameCount = f;
  return true;
}

// Fetch the current icon and decode it. Retries a few times before giving up, because the first
// HTTPS request right after WiFi association often fails (DNS/route not settled, transient TLS) —
// retrying silently avoids a spurious red backend pixel. Updates the WiFi/backend status pixels.
bool fetchIcon() {

  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("Error in WiFi connection");
    setWifiStatus(CRGB::Red);
    return false;
  }
  setWifiStatus(CRGB::Green);

  for (uint8_t attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {

    // The backend is HTTPS; the device has no CA bundle, so skip cert validation.
    WiFiClientSecure client;
    client.setInsecure();

    HTTPClient http;
    HTTPClientWrapper wrapper(http);

    http.begin(client, GET_ICON_URL);
    http.addHeader("X-Api-Key", API_KEY);
    http.addHeader("Accept", "text/plain");

    int httpCode = http.GET();
    if (httpCode == 200) {
      if (parseIconStream(*http.getStreamPtr())) {   // stream-parse; memory stays bounded
        setBackendStatus(CRGB::Green);
        Serial.printf("fetchIcon - frames=%u freeHeap=%u power=%d wakeMin=%d sleepMin=%d refreshMin=%d tz=%s (attempt %u)\n",
                      _frameCount, ESP.getFreeHeap(), _powerOn ? 1 : 0, _wakeMin, _sleepMin, _refreshMin, _tz, attempt);
        return true;
      }
    }

    Serial.printf("fetchIcon - attempt %u/%u failed (http %d)\n", attempt, FETCH_ATTEMPTS, httpCode);
    if (attempt < FETCH_ATTEMPTS) delay(FETCH_RETRY_MS);
  }

  setBackendStatus(CRGB::Red);
  return false;
}

// GET_ICON_URL without its query string -> the backend's default GET, which returns just the
// current icon ref (a few bytes). Used to detect icon changes cheaply before downloading frames.
String refUrl() {
  String u = GET_ICON_URL;
  int q = u.indexOf('?');
  return (q >= 0) ? u.substring(0, q) : u;
}

// Fetch the current icon ref (small). Returns the body, or "" on failure. Retries like fetchIcon()
// so the first request right after association doesn't spuriously fail.
String fetchCurrentRef() {
  for (uint8_t attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;
    HTTPClientWrapper wrapper(http);
    http.begin(client, refUrl());
    http.addHeader("X-Api-Key", API_KEY);
    http.addHeader("Accept", "application/json");

    int httpCode = http.GET();
    if (httpCode == 200) {
      String body = http.getString();
      body.trim();
      if (body.length() > 0) return body;
    }
    Serial.printf("fetchCurrentRef - attempt %u/%u http %d\n", attempt, FETCH_ATTEMPTS, httpCode);
    if (attempt < FETCH_ATTEMPTS) delay(FETCH_RETRY_MS);
  }
  return String();
}

void setup() {
  Serial.begin(9600);
  delay(1000);

  // Build banner: proves which firmware is actually running (compile-time stamp).
  Serial.printf("\n=== 8x8_esp32 build %s %s ===\n", __DATE__, __TIME__);

  // Diagnostic: report why the STA disconnects.
  // reason 201 = AP not found (wrong SSID / 5GHz); 2/15/202 = auth/handshake fail (wrong password).
  WiFi.onEvent([](WiFiEvent_t e, WiFiEventInfo_t info) {
    Serial.printf("\n[WiFi] disconnect reason=%d\n", info.wifi_sta_disconnected.reason);
  }, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);

  // Init LEDs first so we can show a visible boot indicator.
  FastLED.addLeds<WS2812B, WORD_LEDS_PIN, GRB>(_leds, NUM_LEDS);
  FastLED.setMaxPowerInVoltsAndMilliamps(5, MAX_POWER_MA);   // default until the first fetch sets the level

  // Visible reboot indicator: blank -> blue flash -> blank. WS2812B latch their
  // last color across a reset, so without this a reboot looks like nothing changed.
  setAllLEDs(CRGB::Black, _leds, NUM_LEDS);
  delay(500);
  setAllLEDs(CRGB::Blue, _leds, NUM_LEDS);
  delay(500);
  setAllLEDs(CRGB::Black, _leds, NUM_LEDS);
  delay(500);

  // Make the first association after a hard reset fast and reliable: explicit STA mode, no
  // modem sleep (which can stall/slow association), and auto-reconnect.
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  WiFi.begin(ssid, password);

  setWifiStatus(CRGB::Blue);  // WiFi: initializing (blue=init, green=ok, red=ko)
  setBackendStatus(CRGB::Blue);   // backend:  initializing
  showStatusLEDs();           // display init state (safe: animation task not started yet)

  // Let the ESP's own supervisor handle association retries — do NOT disconnect()/begin() in a
  // loop, which tears down in-progress handshakes and makes a marginal signal connect slower.
  uint16_t _n = 0;
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
    if (++_n % 10 == 0) {
      // Reprint build stamp + status so a late serial attach still proves the running build.
      Serial.printf("\n[build %s %s | status=%d]\n", __DATE__, __TIME__, WiFi.status());
    }
  }
  Serial.println("CONNECTED");

  setWifiStatus(CRGB::Green);                // WiFi: connected
  showStatusLEDs();

  // Start NTP time sync in the device's local timezone (DEVICE_TZ, DST handled on-device), so the
  // wake/sleep window is evaluated in local wall-clock time. Non-blocking — the schedule check in the
  // animation task fails open until the first sync lands, so the panel is never stuck dark.
  configTzTime(DEVICE_TZ, "pool.ntp.org", "time.nist.gov");

  // Load the first icon, then hand playback to a dedicated animation task so later network checks
  // (which block) never freeze the animation.
  _frameMutex = xSemaphoreCreateMutex();
  String ref = fetchCurrentRef();
  if (ref.length() > 0 && fetchIcon()) _lastRef = ref;

  xTaskCreate(animationTask, "anim", 4096, NULL, 2, NULL);   // higher priority than loop()
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    setWifiStatus(CRGB::Red);
    delay(FAIL_RETRY_MS);
    return;
  }
  setWifiStatus(CRGB::Green);

  // Cheap change-detection: fetch just the current ref; only download+decode frames if it changed
  // (or we have none yet). Avoids re-downloading the full animation every cycle.
  String ref = fetchCurrentRef();
  if (ref.length() == 0) {
    setBackendStatus(CRGB::Red);
    delay(FAIL_RETRY_MS);
    return;
  }

  if (ref != _lastRef || _frameCount == 0) {
    Serial.print("loop - icon changed, downloading: "); Serial.println(ref);
    // Lock only for the decode so the animation task pauses just while frames are swapped
    // (brief, and only on an actual change). The ref-check above holds no lock, so routine
    // checks never freeze playback.
    xSemaphoreTake(_frameMutex, portMAX_DELAY);
    bool ok = fetchIcon();
    xSemaphoreGive(_frameMutex);
    if (!ok) {
      delay(FAIL_RETRY_MS);      // leave _lastRef unchanged so we retry the download next cycle
      return;
    }
    _lastRef = ref;
  } else {
    setBackendStatus(CRGB::Green);   // unchanged; the animation task keeps playing the loaded frames
  }

  // Re-check interval is server-configurable (line 2 of the payload); REFRESH_MS is only the pre-fetch
  // default. The animation task plays frames while we wait.
  delay((unsigned long)_refreshMin * 60000UL);
}
