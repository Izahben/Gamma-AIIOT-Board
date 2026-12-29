#include "usb_link.h"
#include <Arduino.h>
#include <ArduinoJson.h>
#include <WiFi.h>
#include "climate.h"
#include "cloud.h"
#include "config.h"
#include "display.h"
#include "net.h"
#include "settings.h"
#include "talk.h"
#include "voice.h"

void applyWifi();   // main.cpp

namespace usb {
// The board may be wired through the chip's own USB (Serial) or a USB-UART chip (Serial0): use both.
static String lines[2];

static void reply(Stream& to, JsonDocument& doc) {
  String out;
  serializeJson(doc, out);
  to.println("@" + out);
}

static void info(JsonDocument& d) {
  d["gamma"]  = 1;
  d["fw"]     = GAMMA_FW_VERSION;
  d["host"]   = settings.host;
  d["ssid"]   = settings.ssid;
  d["wifi"]   = net::connected();
  d["online"] = cloud::online();
  d["server"] = cloud::address();
  d["paired"] = cloud::paired();
  d["code"]   = cloud::pairingCode();
  if (cloud::problem().length()) { d["why"] = cloud::problem() + ": " + cloud::problemHint(); d["tries"] = cloud::tries(); }
  d["screen"] = display::ready();
  voice::toJson(d);
}

static bool validHost(const String& h) {
  if (h.length() < 4 || h.length() > 100 || h.indexOf('.') < 1) return false;
  for (char c : h) if (!isalnum((unsigned char)c) && c != '.' && c != '-') return false;
  return true;
}

static void handle(Stream& io, const String& line) {
  JsonDocument in, out;
  if (deserializeJson(in, line)) return;
  String cmd = in["cmd"] | "";
  out["re"] = cmd;
  if (cmd == "info") {
    info(out);
  } else if (cmd == "networks") {
    int n = WiFi.scanNetworks();
    JsonArray list = out["networks"].to<JsonArray>();
    for (int i = 0; i < n && i < 20; i++) {
      JsonObject o = list.add<JsonObject>();
      o["ssid"] = WiFi.SSID(i); o["rssi"] = WiFi.RSSI(i); o["open"] = WiFi.encryptionType(i) == WIFI_AUTH_OPEN;
    }
    WiFi.scanDelete();
  } else if (cmd == "wifi") {
    String ssid = in["ssid"] | "", pass = in["pass"] | "", host = in["host"] | "";
    if (!ssid.length() || ssid.length() > 32 || (pass.length() && (pass.length() < 8 || pass.length() > 63))) out["error"] = "Check the Wi-Fi name and password (8 or more characters)";
    else if (host.length() && !validHost(host)) out["error"] = "That server address is not valid";
    else {
      bool moved = host.length() && host != settings.host;
      if (moved) { settings.saveHost(host); settings.saveIdentity("", ""); }   // another server does not know this board
      settings.saveWifi(ssid, pass);
      out["ok"] = true;
      reply(io, out);
      applyWifi();
      return;
    }
  } else if (cmd == "voice") {
    String err = voice::set(in.as<JsonObjectConst>());
    if (err.length()) out["error"] = err; else out["ok"] = true;
  } else if (cmd == "findscreen") {
    out["ok"] = display::find();
    climate::begin();
    out["sda"] = settings.pin("oled_sda"); out["scl"] = settings.pin("oled_scl");
    cloud::pushState();
#ifdef GAMMA_NO_RADIO
  } else if (cmd == "tape") {
    voice::playTape();
    out["ok"] = true;
  } else if (cmd == "wake") {
    talk::wake();
    out["ok"] = true;
  } else if (cmd == "block") {
    cloud::blockUsualAddress();
    out["ok"] = true;
#endif
  } else {
    out["error"] = "Unknown command";
  }
  reply(io, out);
}

static void feed(Stream& io, String& buf) {
  while (io.available()) {
    char c = io.read();
    if (c == '\n' || c == '\r') { if (buf.startsWith("{")) handle(io, buf); buf = ""; }
    else if (buf.length() < 400) buf += c;
  }
}

void begin() {
  Serial.setRxBufferSize(1024);
  Serial.setTxBufferSize(2048);
  Serial.begin(115200);
  Serial.setTxTimeoutMs(50);        // never hang when no computer is listening
  Serial0.begin(115200);
}

void loop() { feed(Serial, lines[0]); feed(Serial0, lines[1]); }
}
