#include "cloud.h"
#include <WebSocketsClient.h>
#include <WiFi.h>
#include "climate.h"
#include "config.h"
#include "device_store.h"
#include "display.h"
#include "net.h"
#include <lwip/dns.h>
#include "settings.h"

extern DeviceStore devices;
extern const uint8_t caBundleStart[] asm("_binary_x509_crt_bundle_start");
extern const uint8_t caBundleEnd[]   asm("_binary_x509_crt_bundle_end");

namespace cloud {
// The library only says that it is not connected. This also tells when a try failed and why.
struct Link : WebSocketsClient {
  uint32_t failedAt() { return _lastConnectionFail; }
  int tlsError() { char text[8]; return _client.ssl ? _client.ssl->lastError(text, sizeof text) : 0; }
};
static Link     ws;
static String   why, hint;
static uint32_t attempts = 0, lastFail = 0;

static void failed(const String& reason, const String& detail) { why = reason; hint = detail; attempts++; }

static void explainFailure() {
  uint32_t at = ws.failedAt();
  static uint32_t explained = 0;
  if (!at || at == lastFail) return;
  lastFail = at;
  if (explained && millis() - explained < 1000) return;    // the library cleaning up after the same try
  int tls = ws.tlsError();
  // Ask for the address again: some networks cannot reach every address of the server, and the next answer may differ.
  dns_clear_cache();
  IPAddress ip;
  Network.hostByName(settings.host.c_str(), ip);
  explained = millis();
  if (ip == IPAddress((uint32_t)0)) return failed("No internet here", "Check the Wi-Fi");
  if (tls < -1) return failed("Secure link failed", "Error -0x" + String(-tls, HEX));
  failed("No answer from", ip.toString());
}

static bool     started = false, linkUp = false, isPaired = false, wantState = false, wantRestart = false;
static String   code, name = "Gamma";
static uint32_t codeExpires = 0, nextCode = 0, lastPing = 0, lastState = 0, retry = 2000;
static int64_t  clockOffset = 0;        // server time minus ours, in ms

static void send(JsonDocument& doc) {
  String out;
  serializeJson(doc, out);
  ws.sendTXT(out);
}

static void battery(JsonObject out) {
  int pin = settings.pin("batt_adc");
  out["fitted"] = settings.batteryFitted && pin >= 1 && pin <= 10;
  if (!out["fitted"]) return;
#ifndef GAMMA_NO_RADIO     // the emulator has no ADC either
  out["ratio"] = settings.batteryRatio;
  // What the pin reads when pulled up, then down: an unconnected pin follows, a real divider resists.
  pinMode(pin, INPUT_PULLUP);   delay(4); int up   = analogReadMilliVolts(pin);
  pinMode(pin, INPUT_PULLDOWN); delay(4); int down = analogReadMilliVolts(pin);
  pinMode(pin, INPUT);          delay(8);
  analogReadMilliVolts(pin);
  JsonArray s = out["samplesMv"].to<JsonArray>();
  for (int i = 0; i < 12; i++) { s.add(analogReadMilliVolts(pin)); delay(3); }
  out["probe"]["upMv"]   = up;
  out["probe"]["downMv"] = down;
#endif
}

static void command(JsonDocument& msg) {
  uint32_t id = msg["id"] | 0;
  String op = msg["op"] | "";
  JsonObjectConst a = msg["args"];
  int64_t expires = msg["expires"] | (int64_t)0;
  if (expires && (int64_t)millis() + clockOffset > expires) return;   // too late: the app already gave up on it

  JsonDocument doc;
  String err;
  int gpio = a["gpio"] | -1;
  bool full = true;
  doc["t"] = "res";
  doc["id"] = id;
  JsonDocument data;
  if (op == "state") {
  } else if (op == "upsert") {
    err = devices.upsert(gpio, a["name"] | "", a["type"] | "", a["action"] | "none", a["target"] | -1);
  } else if (op == "remove") {
    err = devices.remove(gpio);
  } else if (op == "toggle") {
    err = devices.setState(gpio, a["state"] | -1);
  } else if (op == "servo") {
    int angle = a["angle"] | -1;
    err = devices.setAngle(gpio, angle);
    data["gpio"] = gpio; data["angle"] = angle; full = false;
  } else if (op == "pins") {
    err = settings.setPins(a["pins"], a["hw"]);
    if (!err.length()) { display::begin(); climate::begin(); }
  } else if (op == "sensors") {
    battery(data["battery"].to<JsonObject>());
    climate::readNow();
    climate::toJson(data);
    full = false;
  } else if (op == "climate") {
    err = climate::set(a["name"] | "", a["sda"] | -1, a["scl"] | -1);
  } else if (op == "climate_off") {
    climate::remove();
  } else {
    err = "Unknown command " + op;
  }
  doc["ok"] = err.length() == 0;
  if (err.length()) doc["error"] = err;
  else { if (full) buildState(data); doc["data"] = data; }
  send(doc);
}

static void askForCode() { code = ""; ws.sendTXT("{\"t\":\"code\"}"); nextCode = millis() + 30000; }

static void message(const char* text, size_t len) {
  if (len == 4 && !memcmp(text, "pong", 4)) return;
  JsonDocument m;
  if (deserializeJson(m, text, len)) return;
  String t = m["t"] | "";
  if (t == "cmd") command(m);
  else if (t == "registered") {
    settings.saveIdentity(m["id"] | "", m["secret"] | "");
    wantRestart = true;                                    // reconnect as ourselves
  } else if (t == "unknown_board") {
    settings.saveIdentity("", "");
    wantRestart = true;
  } else if (t == "welcome") {
    linkUp = true;
    retry = 2000;
    why = hint = ""; attempts = 0;
    clockOffset = (m["time"] | (int64_t)0) - (int64_t)millis();
    isPaired = m["paired"] | false;
    name = m["name"] | "Gamma";
    code = "";
    if (!isPaired) askForCode();
  } else if (t == "code") {
    code = m["code"] | "";
    uint32_t life = (m["expiresIn"] | 600) * 1000UL;
    codeExpires = nextCode = millis() + life - 5000;
  } else if (t == "code_wait") {
    nextCode = millis() + (m["retryIn"] | 600) * 1000UL;
  } else if (t == "paired") {
    isPaired = true; code = "";
    name = m["name"] | "Gamma";
    display::flash("Linked to your account");
  } else if (t == "name") {
    name = m["name"] | "Gamma";
  } else if (t == "unpaired") {
    isPaired = false; name = "Gamma";
    askForCode();
  }
}

static void onEvent(WStype_t type, uint8_t* payload, size_t len) {
  if (type == WStype_CONNECTED) {
    JsonDocument doc;
    doc["fw"] = GAMMA_FW_VERSION;
    if (settings.id.length()) {
      doc["t"] = "hello"; doc["id"] = settings.id; doc["secret"] = settings.secret;
      JsonDocument state;
      buildState(state);
      doc["state"] = state;
    } else {
      doc["t"] = "register";
    }
    send(doc);
    lastPing = millis();
  } else if (type == WStype_DISCONNECTED) {
    // A try that never reached the server also ends here ("TCP connection cleanup"): explainFailure() has the reason.
    bool reached = payload && len && !String((const char*)payload).startsWith("TCP connection");
    if (!linkUp && !wantRestart && reached && net::connected()) { failed("Server refused", String((const char*)payload).substring(0, 21)); lastFail = ws.failedAt(); }
    linkUp = false; code = "";
    retry = min<uint32_t>(retry * 2, reached ? 30000 : 10000);     // be back quickly after a network problem
    ws.setReconnectInterval(retry + esp_random() % 1000);
  } else if (type == WStype_TEXT) {
    message((const char*)payload, len);
  }
}

void begin() {
  if (started) return;
  started = true;
  ws.onEvent(onEvent);
  ws.setReconnectInterval(2000);
  ws.enableHeartbeat(25000, 8000, 2);
  static String headers;
  headers = "X-Gamma-Board: " + settings.id;
  ws.setExtraHeaders(headers.c_str());
  ws.beginSslWithBundle(settings.host.c_str(), 443, "/v1/board/ws", caBundleStart, caBundleEnd - caBundleStart, "");
}

void restart() {
  ws.disconnect();
  started = linkUp = isPaired = false;
  code = "";
  if (net::connected()) begin();
}

void loop() {
  if (!started) return;
  if (wantRestart) { wantRestart = false; restart(); return; }
  if (!net::connected()) { if (linkUp) ws.disconnect(); return; }
  ws.loop();
  if (!linkUp) explainFailure();
  if (!linkUp) return;
  uint32_t now = millis();
  if (now - lastPing > 25000) { lastPing = now; ws.sendTXT("ping"); }
  if (!isPaired && nextCode && (int32_t)(now - nextCode) >= 0) askForCode();
  if (wantState && now - lastState > 100) {
    wantState = false; lastState = now;
    JsonDocument doc;
    buildState(doc);
    doc["t"] = "state";
    send(doc);
  }
}

bool online() { return linkUp; }
bool paired() { return linkUp && isPaired; }
String pairingCode() { return linkUp && !isPaired && (int32_t)(millis() - codeExpires) < 0 ? code : String(); }
String boardName() { return name; }
String problem() { return linkUp ? String() : why; }
String problemHint() { return hint; }
uint32_t tries() { return attempts; }
void pushState() { wantState = true; }
void event(const String& n, const String& text) {
  if (!linkUp) return;
  JsonDocument doc;
  doc["t"] = "event"; doc["name"] = n; doc["text"] = text;
  send(doc);
}
}
