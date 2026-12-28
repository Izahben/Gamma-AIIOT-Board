#include "climate.h"
#include <Preferences.h>
#include <Wire.h>
#include "bme280.h"
#include "cloud.h"
#include "display.h"
#include "settings.h"

namespace climate {
struct Bus {
  TwoWire* w = &Wire;
  bool write(uint8_t a, uint8_t reg, uint8_t v) { w->beginTransmission(a); w->write(reg); w->write(v); return w->endTransmission() == 0; }
  bool read(uint8_t a, uint8_t reg, uint8_t* out, size_t n) {
    w->beginTransmission(a);
    w->write(reg);
    if (w->endTransmission(false) != 0 || w->requestFrom(a, (uint8_t)n) != n) return false;
    for (size_t i = 0; i < n; i++) out[i] = w->read();
    return true;
  }
  void wait(int ms) { delay(ms); }
};

static Preferences nvs;
static Bus bus;
static Bme280<Bus> chip;
static char  name[24] = "";       // fixed buffer: the local web server reads it from another task
static bool  found = false, ok = false;
static float sentT = -999, sentH = -999;
static uint32_t lastRead = 0, lastPush = 0;

static void start() {
  found = ok = false;
  int sda = settings.pin("sensor_sda"), scl = settings.pin("sensor_scl");
  if (sda >= 0 && scl >= 0) {
    bus.w = &Wire1;
    Wire1.end();
    Wire1.begin(sda, scl, 100000);
  } else {
    bus.w = &Wire;
    sda = settings.pin("oled_sda"); scl = settings.pin("oled_scl");
    if (sda < 0 || scl < 0) return;
    if (!display::ready()) Wire.begin(sda, scl, 100000);  // otherwise the screen already started these wires
  }
  bus.w->setTimeOut(20);
  found = chip.begin(bus);
}

void begin() {
  nvs.begin("gamma-env", false);
  strlcpy(name, nvs.getString("name", "").c_str(), sizeof name);
  if (name[0]) start();
}

bool configured() { return name[0] != 0; }

bool readNow() {
  if (!name[0]) return false;
  if (!found) start();                                    // it may have been plugged in again
  ok = found && chip.measure();
  if (!ok) found = false;
  lastRead = millis();
  return ok;
}

static String setPins(int sda, int scl) {
  JsonDocument d;
  if (sda < 0) { d["sensor_sda"] = nullptr; d["sensor_scl"] = nullptr; }
  else { d["sensor_sda"] = sda; d["sensor_scl"] = scl; }
  return settings.setPins(d.as<JsonObjectConst>(), JsonObjectConst());
}

String set(const String& n, int sda, int scl) {
  String label = n;
  label.trim();
  if (!label.length() || label.length() > 23) return "Give the sensor a name of 1 to 23 characters";
  if ((sda < 0) != (scl < 0)) return "Set both SDA and SCL, or neither";
  if (sda == settings.pin("oled_sda") && scl == settings.pin("oled_scl")) sda = scl = -1;
  int oldSda = settings.pin("sensor_sda"), oldScl = settings.pin("sensor_scl");
  String err = setPins(sda, scl);
  if (err.length()) return err;
  start();
  if (!found || !chip.measure()) {
    setPins(oldSda, oldScl);
    start();
    return "No BMP280 or BME280 answered. Check VCC (3.3 V), GND, SDA and SCL";
  }
  strlcpy(name, label.c_str(), sizeof name);
  nvs.putString("name", name);
  readNow();
  return "";
}

void remove() {
  name[0] = 0;
  found = ok = false;
  nvs.remove("name");
  if (settings.pin("sensor_sda") >= 0) Wire1.end();
  setPins(-1, -1);
}

void loop() {
  if (!name[0] || millis() - lastRead < 5000) return;
  bool was = ok;
  readNow();
  uint32_t since = millis() - lastPush;
  bool moved = ok && (fabsf(chip.tempC - sentT) >= 0.3f || (chip.humid && fabsf(chip.humidity - sentH) >= 2));
  if (was != ok || (moved && since > 30000) || since > 300000) {   // enough to feel live without constant traffic
    lastPush = millis();
    sentT = chip.tempC;
    sentH = chip.humidity;
    cloud::pushState();
  }
}

void toJson(JsonDocument& doc) {
  if (!name[0]) { doc["climate"] = nullptr; return; }
  JsonObject o = doc["climate"].to<JsonObject>();
  o["name"] = String(name);
  o["ok"]   = ok;
  if (!ok) return;
  o["chip"]     = chip.humid ? "BME280" : "BMP280";
  o["tempC"]    = roundf(chip.tempC * 10) / 10;
  o["pressure"] = roundf(chip.hPa * 10) / 10;
  if (chip.humid) o["humidity"] = roundf(chip.humidity);
}

String line() {
  if (!name[0]) return "";
  if (!ok) return "Sensor not answering";
  String s = String(chip.tempC, 1) + " C";
  if (chip.humid) s += "  " + String((int)roundf(chip.humidity)) + " %";
  return s;
}
}
