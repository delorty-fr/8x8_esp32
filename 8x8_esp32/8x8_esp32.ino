#include <WiFi.h>
#include <WiFiProv.h>
#include <FastLED.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>

#include <string>

#define WORD_LEDS_PIN 17
#define MATRIX_WIDTH  8
#define MATRIX_HEIGHT 8
#define NUM_LEDS      MATRIX_WIDTH*MATRIX_HEIGHT

#define WIFI_STATUS_LED 0   // pixel index: WiFi connection status
#define AWS_STATUS_LED  1   // pixel index: AWS/Lambda fetch status

CRGB _leds[NUM_LEDS];

// State of the two dedicated status pixels (red = problem, green = ok, black = idle).
CRGB _wifiStatus = CRGB::Black;
CRGB _awsStatus  = CRGB::Black;

// WiFi + AWS credentials live in secrets.h (gitignored).
// Copy secrets.h.example to secrets.h and fill in your values.
#include "secrets.h"

void setAllLEDs(CRGB c, CRGB* strip, uint16_t numLeds) {
  for (uint16_t i = 0; i < numLeds; ++i) {
      strip[i] = c;
  }
  FastLED.show();
}

// Redraw both dedicated status pixels on top of the current buffer, then push.
void showStatusLEDs() {
  _leds[WIFI_STATUS_LED] = _wifiStatus;
  _leds[AWS_STATUS_LED]  = _awsStatus;
  FastLED.show();
}

void setWifiStatus(CRGB c) { _wifiStatus = c; showStatusLEDs(); }
void setAwsStatus(CRGB c)  { _awsStatus  = c; showStatusLEDs(); }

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

int charToHex(char *value) {
  char *ptr;
  return strtoul(value, &ptr ,16);
}

void displayIcon(CRGB* pixelValues) {

  if(WiFi.status() != WL_CONNECTED){
    Serial.println("Error in WiFi connection");
    setWifiStatus(CRGB::Red);
    return;
  }
  setWifiStatus(CRGB::Green);

  // API Gateway is HTTPS; the device has no CA bundle, so skip cert validation.
  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient http;
  HTTPClientWrapper wrapper(http);

  http.begin(client, GET_ICON_URL);
  http.addHeader("X-Api-Key", LAMBDA_API_KEY);
  http.addHeader("Accept", "application/json");
  http.addHeader("Content-Type", "application/json");

  int httpCode = http.GET();
  String content = http.getString();

  if (httpCode != 200) {
    setAwsStatus(CRGB::Red);
    Serial.print("displayIcon - error code: ");  Serial.println(httpCode);
    Serial.print("displayIcon - content: ");  Serial.println(content);
    return;
  }
  setAwsStatus(CRGB::Green);

  Serial.println(content);
  
  // String -> char *
  char char_content[content.length() + 1];
  content.toCharArray(char_content, content.length() + 1);
  
  char *result = char_content+1; 
  char *value;
  const char *delimiter =" ";
  uint8_t i = 0;
  value = strtok(result, delimiter);
  while (value != NULL && i < NUM_LEDS) {
    pixelValues[i] = CRGB(charToHex(value));
    value=strtok(NULL, delimiter);
    i++;
  }
  FastLED.show();  // render the full icon; status pixels are covered by icon data when healthy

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
  FastLED.setMaxPowerInVoltsAndMilliamps(5, 200);

  // Visible reboot indicator: blank -> blue flash -> blank. WS2812B latch their
  // last color across a reset, so without this a reboot looks like nothing changed.
  setAllLEDs(CRGB::Black, _leds, NUM_LEDS);
  delay(500);
  setAllLEDs(CRGB::Blue, _leds, NUM_LEDS);
  delay(500);
  setAllLEDs(CRGB::Black, _leds, NUM_LEDS);
  delay(500);

  WiFi.begin(ssid, password);

  setWifiStatus(CRGB::Blue);  // WiFi: initializing (blue=init, green=ok, red=ko)
  setAwsStatus(CRGB::Blue);   // AWS:  initializing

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
  delay(1000);
}

void loop() {
  displayIcon(_leds);
  delay(30000);
}
