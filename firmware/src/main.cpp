#include <Arduino.h>
#include <WiFi.h>
#include <ESPAsyncWebServer.h>
#include <ArduinoJson.h>

#include "battery.h"
#include "climate.h"
#include "cloud.h"
#include "config.h"
#include "device_store.h"
#include "display.h"
#include "net.h"
#include "ota.h"
#include "settings.h"
#include "talk.h"
#include "usb_link.h"
#include "voice.h"
#include "web_assets.h"   // generated from web/ by scripts/embed_web.py

AsyncWebServer server(80);
DeviceStore devices;
void applyWifi();

// ---------- helpers ----------

static void sendJson(AsyncWebServerRequest* req, int code, JsonDocument& doc) {
  String out;
  serializeJson(doc, out);
  AsyncWebServerResponse* r = req->beginResponse(code, "application/json", out);
  r->addHeader("Cache-Control", "no-store");
  req->send(r);
}

static void sendError(AsyncWebServerRequest* req, int code, const String& msg) {
  JsonDocument doc;
  doc["error"] = msg;
  sendJson(req, code, doc);
}

// The whole picture of this board, for the local page and the cloud alike.
void buildState(JsonDocument& doc) {
  JsonObject info = doc["info"].to<JsonObject>();
  bool sta = WiFi.status() == WL_CONNECTED;
  info["fw"]      = GAMMA_FW_VERSION;
  info["chip"]    = ESP.getChipModel();
  info["flashMB"] = ESP.getFlashChipSize() / (1024 * 1024);
  info["ssid"]    = sta ? WiFi.SSID() : apName();
  info["ip"]      = (sta ? WiFi.localIP() : WiFi.softAPIP()).toString();
  info["heap"]    = ESP.getFreeHeap();
  info["uptime"]  = millis() / 1000;
  if (sta) info["rssi"] = WiFi.RSSI();
  info["screen"] = display::ready();
  info["ota"] = true;                                      // can be updated without a cable
  devices.toJson(doc);
  settings.toJson(doc);
  climate::toJson(doc);
  battery::toJson(doc);
  voice::toJson(doc);
  JsonObject blocked = doc["blocked"].to<JsonObject>();   // pins the app should refuse up front
  for (int g = 0; g <= 48; g++) {
    if (const char* why = DeviceStore::pinBlockReason(g)) blocked[String(g)] = why;
  }
}

static void sendState(AsyncWebServerRequest* req) {
  JsonDocument doc;
  buildState(doc);
  sendJson(req, 200, doc);
}

// After a change made on the local page, let the cloud know too.
static void changed(AsyncWebServerRequest* req) { cloud::pushState(); sendState(req); }

// POST form param -> integer. Returns false if missing or not a plain number.
static bool intParam(AsyncWebServerRequest* req, const char* name, int& out) {
  if (!req->hasParam(name, true)) return false;
  String v = req->getParam(name, true)->value();
  v.trim();
  if (v.length() == 0 || v.length() > 3) return false;
  for (size_t i = 0; i < v.length(); i++) if (!isdigit((unsigned char)v[i])) return false;
  out = v.toInt();
  return true;
}

static String strParam(AsyncWebServerRequest* req, const char* name, const char* def = "") {
  return req->hasParam(name, true) ? req->getParam(name, true)->value() : String(def);
}

// ---------- routes ----------

static const char SETUP_PAGE[] PROGMEM = R"HTML(<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Gamma setup</title>
<style>body{font:16px system-ui;background:#080a0d;color:#e2e8f0;max-width:380px;margin:0 auto;padding:24px}h1{color:#00e5a0}label{display:block;margin:14px 0 4px}input,button{font:inherit;width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #28334a;background:#161b24;color:inherit}button{background:#00e5a0;color:#04120d;font-weight:700;margin-top:18px}</style>
<h1>Gamma setup</h1><p>Connect your board to your home Wi-Fi (2.4 GHz).</p><form id=f><label>Wi-Fi name</label><input name=ssid maxlength=32 required><label>Password</label><input name=pass type=password maxlength=63><button>Connect</button></form><p id=m></p>
<script>f.onsubmit=async e=>{e.preventDefault();m.textContent='Saving...';try{const r=await fetch('/api/wifi',{method:'POST',body:new URLSearchParams(new FormData(f))});const d=await r.json();m.textContent=r.ok?'Saved. This Wi-Fi will close and the board screen shows a pairing code when it is online.':d.error}catch{m.textContent='Could not reach the board.'}}</script>)HTML";

// Everything local is served only on the board's own Wi-Fi, never to the whole home network.
static bool onlyLocal(AsyncWebServerRequest* req) { return ON_AP_FILTER(req); }

static volatile bool wifiChanged = false;

static void setupRoutes() {
  server.on("/setup", HTTP_GET, [](AsyncWebServerRequest* req) { req->send(200, "text/html", (const uint8_t*)SETUP_PAGE, strlen_P(SETUP_PAGE)); }).setFilter(onlyLocal);
  server.on("/api/wifi", HTTP_POST, [](AsyncWebServerRequest* req) {
    String ssid = strParam(req, "ssid"), pass = strParam(req, "pass");
    if (!ssid.length() || ssid.length() > 32 || (pass.length() && (pass.length() < 8 || pass.length() > 63)))
      return sendError(req, 400, "Check the Wi-Fi name and password (8 or more characters)");
    settings.saveWifi(ssid, pass);
    JsonDocument doc;
    doc["ok"] = true;
    sendJson(req, 200, doc);
    wifiChanged = true;                 // applied from loop(), after this answer has gone out
  }).setFilter(onlyLocal);

  // static files embedded in flash (index.html, fonts, ...)
  for (size_t i = 0; i < WEB_ASSET_COUNT; i++) {
    const WebAsset* a = &WEB_ASSETS[i];
    server.on(a->path, HTTP_GET, [a](AsyncWebServerRequest* req) {
      AsyncWebServerResponse* r = req->beginResponse(200, a->mime, a->data, a->len);
      if (a->gzip) r->addHeader("Content-Encoding", "gzip");
      r->addHeader("Cache-Control", a->gzip ? "no-cache" : "public, max-age=604800");
      req->send(r);
    }).setFilter(onlyLocal);
  }

  server.on("/api/state", HTTP_GET, [](AsyncWebServerRequest* req) { sendState(req); }).setFilter(onlyLocal);

  // create or update: gpio, name, type
  server.on("/api/devices", HTTP_POST, [](AsyncWebServerRequest* req) {
    int gpio;
    if (!intParam(req, "gpio", gpio)) return sendError(req, 400, "Missing or invalid gpio");
    String err = devices.upsert(gpio, strParam(req, "name"), strParam(req, "type", "led"), strParam(req, "action", "none"), strParam(req, "target", "-1").toInt());
    if (err.length()) return sendError(req, 400, err);
    changed(req);
  }).setFilter(onlyLocal);

  // remove: gpio
  server.on("/api/remove", HTTP_POST, [](AsyncWebServerRequest* req) {
    int gpio;
    if (!intParam(req, "gpio", gpio)) return sendError(req, 400, "Missing or invalid gpio");
    String err = devices.remove(gpio);
    if (err.length()) return sendError(req, 404, err);
    changed(req);
  }).setFilter(onlyLocal);

  // toggle / set: gpio, [state=0|1]
  server.on("/api/toggle", HTTP_POST, [](AsyncWebServerRequest* req) {
    int gpio;
    if (!intParam(req, "gpio", gpio)) return sendError(req, 400, "Missing or invalid gpio");
    int state = -1;
    if (req->hasParam("state", true)) state = strParam(req, "state") == "1" ? 1 : 0;
    String err = devices.setState(gpio, state);
    if (err.length()) return sendError(req, 404, err);
    changed(req);
  }).setFilter(onlyLocal);

  // move a servo: gpio, angle (0-180). Small reply: this is called many times while dragging.
  server.on("/api/servo", HTTP_POST, [](AsyncWebServerRequest* req) {
    int gpio, angle;
    if (!intParam(req, "gpio", gpio) || !intParam(req, "angle", angle))
      return sendError(req, 400, "Missing or invalid gpio/angle");
    String err = devices.setAngle(gpio, angle);
    if (err.length()) return sendError(req, 400, err);
    JsonDocument doc;
    doc["gpio"]  = gpio;
    doc["angle"] = angle;
    sendJson(req, 200, doc);
    cloud::pushState();
  }).setFilter(onlyLocal);

  server.onNotFound([](AsyncWebServerRequest* req) { req->send(404, "text/plain", "Not found"); });
}

// ---------- Wi-Fi ----------
// With no saved network, or when it cannot be reached, the board opens its own Wi-Fi. Once online that closes.

static bool     apOn = false;
static uint32_t wifiLost = 0, onlineSince = 0;

static void openAp() {
  if (apOn) return;
  WiFi.mode(settings.ssid.length() ? WIFI_AP_STA : WIFI_AP);
  WiFi.softAPConfig(IPAddress(192, 168, 4, 1), IPAddress(192, 168, 4, 1), IPAddress(255, 255, 255, 0));
  apOn = WiFi.softAP(apName(), settings.apPass, AP_CHANNEL, 0, AP_MAX_CLIENTS);
}

void applyWifi() {
#ifdef GAMMA_NO_RADIO       // for running in an emulator, which has no Wi-Fi
  return;
#endif
  wifiLost = millis();
  onlineSince = 0;
  if (!settings.ssid.length()) { openAp(); return; }
  WiFi.mode(apOn ? WIFI_AP_STA : WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.disconnect();
  WiFi.begin(settings.ssid.c_str(), settings.pass.length() ? settings.pass.c_str() : nullptr);
}

static void wifiLoop() {
#ifdef GAMMA_NO_RADIO
  if (!onlineSince && net::connected()) { onlineSince = millis(); cloud::restart(); }
  return;
#endif
  if (wifiChanged) { wifiChanged = false; delay(300); applyWifi(); }
  if (WiFi.status() == WL_CONNECTED) {
    if (!onlineSince) { onlineSince = millis(); cloud::restart(); }
    wifiLost = millis();
    if (apOn && WiFi.softAPgetStationNum() == 0 && millis() - onlineSince > 5000) {
      WiFi.softAPdisconnect(true);
      WiFi.mode(WIFI_STA);
      apOn = false;
    }
  } else {
    onlineSince = 0;
    if (millis() - wifiLost > 25000) openAp();
  }
}

// ---------- screen ----------

static uint32_t lastBusy = 0;             // when somebody last talked to the board or pressed something

static void screenLoop() {
  static uint32_t last = 0;
  if (ota::active()) {
    if (millis() - last > 300) { last = millis(); display::show("Updating", String(ota::percent()) + " %", "Keep me switched on"); }
    return;
  }
  if (cloud::paired() || talk::active()) {
    face::Scene s;
    static String foot;
    if (talk::scene(s)) { if (talk::active()) lastBusy = millis(); }
    else if (millis() - lastBusy > 180000) s.mood = face::ASLEEP;          // dozes off after three quiet minutes
    else {
      String room = climate::line();
      foot = room.length() && (millis() / 6000) % 2 ? room : "Say \"" + voice::name() + "\"";
      s.foot = foot.c_str();
    }
    s.battery = battery::percent();
    return display::scene(s);
  }
  if (millis() - last < 300) return;
  last = millis();
  if (cloud::pairingCode().length()) return display::code(cloud::pairingCode());
  if (net::connected() && cloud::problem().length()) return display::show("Cannot reach Gamma", cloud::problem(), cloud::problemHint(), "Try " + String(cloud::tries()) + ", still trying");
  if (net::connected()) return display::show("Gamma", "Connecting to", "the Gamma server...");
  if (apOn) return display::show(apName(), "Password: " + settings.apPass, "Join, then open", "192.168.4.1/setup");
  display::show("Gamma", "Joining Wi-Fi", settings.ssid);
}

// ---------- buttons and switches ----------
// Their own small task, so a press still works while the link is busy reconnecting.

struct InputEvent { char type[8]; char text[48]; };
static QueueHandle_t inputEvents;

static void inputTask(void*) {
  for (;;) {
    devices.pollInputs([](const String& type, const String& text) {
      InputEvent e = {};
      strlcpy(e.type, type.c_str(), sizeof e.type);
      strlcpy(e.text, text.c_str(), sizeof e.text);
      xQueueSend(inputEvents, &e, 0);
    });
    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

static void inputLoop() {
  InputEvent e;
  while (xQueueReceive(inputEvents, &e, 0)) {
    if (e.type[0]) { lastBusy = millis(); cloud::event(e.type, e.text); display::flash(e.text, 1200); }
    cloud::pushState();
  }
}

// ---------- main ----------

void setup() {
  usb::begin();
  settings.begin();
  devices.begin();
  devices.reservedPin = [](int g) { return settings.reservedBy(g); };
  display::begin();
  climate::begin();
  battery::begin();
  display::show("Gamma", "Starting...", "", GAMMA_FW_VERSION);
  inputEvents = xQueueCreate(16, sizeof(InputEvent));
  xTaskCreate(inputTask, "inputs", 4096, nullptr, 2, nullptr);
  voice::begin();
  WiFi.persistent(false);
  net::begin();
  applyWifi();
  setupRoutes();
#ifndef GAMMA_NO_RADIO
  server.begin();
#endif
}

void loop() {
  wifiLoop();
  cloud::loop();
  usb::loop();
  inputLoop();
  climate::loop();
  battery::loop(talk::active());
  if (voice::changed()) cloud::pushState();
  if (voice::heard()) {
    lastBusy = millis();
    talk::wake();
    cloud::pushState();
  }
  talk::loop();
  ota::loop();
  screenLoop();
  display::loop();
  delay(2);
}
