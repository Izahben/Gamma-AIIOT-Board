#include "device_store.h"
#include "config.h"

static const char* NVS_NS  = "gamma";
static const char* NVS_KEY = "devs";

const char* DeviceStore::pinBlockReason(int g) {
  if (!((g >= 0 && g <= 21) || (g >= 26 && g <= 48))) return "does not exist on the ESP32-S3";
  if (g >= 26 && g <= 32) return "is used by the flash chip";
#if OCTAL_PSRAM
  if (g >= 33 && g <= 37) return "is used by the octal PSRAM";
#endif
  if (g == 19 || g == 20) return "is the USB D-/D+ pair";
  if (g == 43 || g == 44) return "is the serial console (UART0)";
  return nullptr;
}

void DeviceStore::begin() {
  prefs_.begin(NVS_NS, false);
  load();
}

Device* DeviceStore::find(int gpio) {
  for (auto& d : devices_) if (d.gpio == gpio) return &d;
  return nullptr;
}

// ---------- pin modes ----------
// LEDs and relays are plain digital outputs (only the polarity differs).
// Servos use LEDC PWM at 50 Hz.

static bool isServo(const String& type) { return type == "servo"; }

static bool activeLow(const String& type) {
  return type == "relay" ? (RELAY_ACTIVE_LOW != 0) : (LED_ACTIVE_LOW != 0);
}

static bool supportedType(const String& type) {
  return type == "led" || type == "relay" || type == "servo";
}

static int servoCount(const std::vector<Device>& list) {
  int n = 0;
  for (const auto& d : list) if (isServo(d.type)) n++;
  return n;
}

// angle (0-180) -> LEDC duty for a 20 ms period
static uint32_t servoDuty(int angle) {
  uint32_t us = SERVO_MIN_US + (uint32_t)(SERVO_MAX_US - SERVO_MIN_US) * (uint32_t)angle / 180;
  return (uint32_t)(((uint64_t)us * ((1UL << SERVO_PWM_BITS) - 1)) / (1000000UL / SERVO_FREQ_HZ));
}

// Take over a pin in the right mode, starting from the OFF state / default angle.
static bool setupPin(const Device& d) {
  if (isServo(d.type)) {
    if (!ledcAttach(d.gpio, SERVO_FREQ_HZ, SERVO_PWM_BITS)) return false;
    ledcWrite(d.gpio, servoDuty(d.angle));
    return true;
  }
  int off = activeLow(d.type) ? HIGH : LOW;   // OFF level first, so a relay doesn't click
  digitalWrite(d.gpio, off);
  pinMode(d.gpio, OUTPUT);
  digitalWrite(d.gpio, off);
  return true;
}

static void releasePin(const Device& d) {
  if (isServo(d.type)) {
    ledcDetach(d.gpio);
  } else {
    digitalWrite(d.gpio, activeLow(d.type) ? HIGH : LOW);   // OFF before letting go
  }
  pinMode(d.gpio, INPUT);
}

void DeviceStore::drive(const Device& d) {
  if (isServo(d.type)) {
    ledcWrite(d.gpio, servoDuty(d.angle));
    return;
  }
  digitalWrite(d.gpio, (d.on != activeLow(d.type)) ? HIGH : LOW);
}

static bool validName(const String& s) {
  if (s.length() < 1 || s.length() > NAME_MAX_LEN) return false;
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (!(isalnum((unsigned char)c) || c == ' ' || c == '_' || c == '-')) return false;
  }
  return true;
}

// ---------- public API ----------

String DeviceStore::upsert(int gpio, String name, const String& type) {
  name.trim();
  if (const char* why = pinBlockReason(gpio)) return "GPIO " + String(gpio) + " " + why;
  if (!validName(name)) return "Name must be 1-" + String(NAME_MAX_LEN) + " characters: letters, digits, space, _ or -";
  if (!supportedType(type)) return "Only LED, Relay and Servo are supported for now (got '" + type + "')";

  for (const auto& d : devices_) {
    if (d.gpio != gpio && d.name.equalsIgnoreCase(name))
      return "Name '" + name + "' is already used by GPIO " + String(d.gpio);
  }

  Device* d = find(gpio);
  bool becomesServo = isServo(type) && !(d && isServo(d->type));
  if (becomesServo && servoCount(devices_) >= MAX_SERVOS)
    return "Servo limit reached (" + String(MAX_SERVOS) + " PWM channels)";

  if (d) {
    if (d->type == type) {
      d->name = name;
    } else {
      releasePin(*d);   // switching type: let go of the old mode first
      d->name  = name;
      d->type  = type;
      d->on    = false;
      d->angle = SERVO_DEFAULT_ANGLE;
      if (!setupPin(*d)) {
        devices_.erase(devices_.begin() + (d - &devices_[0]));
        save();
        return "Could not start PWM on GPIO " + String(gpio);
      }
    }
  } else {
    if (devices_.size() >= MAX_DEVICES) return "Device limit reached (" + String(MAX_DEVICES) + ")";
    Device nd = {(uint8_t)gpio, name, type, false, SERVO_DEFAULT_ANGLE};
    if (!setupPin(nd)) return "Could not start PWM on GPIO " + String(gpio);
    devices_.push_back(nd);
  }
  save();
  return "";
}

String DeviceStore::remove(int gpio) {
  for (size_t i = 0; i < devices_.size(); i++) {
    if (devices_[i].gpio == gpio) {
      releasePin(devices_[i]);   // OFF / stop PWM, then release the pin
      devices_.erase(devices_.begin() + i);
      save();
      return "";
    }
  }
  return "GPIO " + String(gpio) + " has no device";
}

String DeviceStore::setState(int gpio, int state) {
  Device* d = find(gpio);
  if (!d) return "GPIO " + String(gpio) + " has no device";
  if (isServo(d->type)) return "GPIO " + String(gpio) + " is a servo: set its angle instead";
  d->on = (state < 0) ? !d->on : (state != 0);
  drive(*d);
  return "";   // runtime state is not saved: devices always boot OFF
}

String DeviceStore::setAngle(int gpio, int angle) {
  Device* d = find(gpio);
  if (!d) return "GPIO " + String(gpio) + " has no device";
  if (!isServo(d->type)) return "GPIO " + String(gpio) + " is not a servo";
  if (angle < 0 || angle > 180) return "Angle must be 0-180";
  d->angle = angle;
  drive(*d);
  return "";   // not saved: the angle changes constantly while dragging
}

void DeviceStore::toJson(JsonDocument& doc) const {
  JsonArray arr = doc["devices"].to<JsonArray>();
  for (const auto& d : devices_) {
    JsonObject o = arr.add<JsonObject>();
    o["gpio"] = d.gpio;
    o["name"] = d.name;
    o["type"] = d.type;
    o["on"]   = d.on;
    if (isServo(d.type)) o["angle"] = d.angle;
  }
}

void DeviceStore::save() {
  JsonDocument doc;
  JsonArray arr = doc.to<JsonArray>();
  for (const auto& d : devices_) {
    JsonObject o = arr.add<JsonObject>();
    o["g"] = d.gpio;
    o["n"] = d.name;
    o["t"] = d.type;
  }
  String out;
  serializeJson(doc, out);
  prefs_.putString(NVS_KEY, out);
}

void DeviceStore::load() {
  String raw = prefs_.getString(NVS_KEY, "[]");
  JsonDocument doc;
  if (deserializeJson(doc, raw)) return;   // corrupt -> start empty
  for (JsonObject o : doc.as<JsonArray>()) {
    int g = o["g"] | -1;
    String n = o["n"] | "";
    String t = o["t"] | "led";
    if (pinBlockReason(g) || !validName(n) || !supportedType(t) || find(g)) continue;
    if (isServo(t) && servoCount(devices_) >= MAX_SERVOS) continue;
    Device nd = {(uint8_t)g, n, t, false, SERVO_DEFAULT_ANGLE};
    if (!setupPin(nd)) continue;
    devices_.push_back(nd);
  }
  Serial.printf("[gamma] restored %u device(s)\n", (unsigned)devices_.size());
}
