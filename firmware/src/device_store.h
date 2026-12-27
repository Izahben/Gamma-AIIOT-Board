#pragma once
#include <Arduino.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include <vector>

struct Device {
  uint8_t gpio;
  String  name;
  String  type;   // "led", "relay" or "servo"
  bool    on;
  int     angle;  // servo only, 0-180 (not saved: servos start at SERVO_DEFAULT_ANGLE)
};

// Owns the configured devices: validates, drives the GPIOs, persists to NVS.
class DeviceStore {
 public:
  void begin();

  // Each returns "" on success, otherwise a human-readable error.
  String upsert(int gpio, String name, const String& type);
  String remove(int gpio);
  String setState(int gpio, int state);   // 0 = off, 1 = on, -1 = toggle (LED / relay)
  String setAngle(int gpio, int angle);   // servo only, 0-180

  void toJson(JsonDocument& doc) const;   // fills doc["devices"]

  // nullptr if the GPIO can be used, otherwise the reason it can't.
  static const char* pinBlockReason(int gpio);

 private:
  std::vector<Device> devices_;
  Preferences prefs_;

  Device* find(int gpio);
  void drive(const Device& d);
  void load();
  void save();
};
