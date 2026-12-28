#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>

// Everything the board remembers besides its devices, kept in NVS.
struct BoardPin { const char* key; const char* label; int gpio; };
constexpr int BOARD_PINS = 11;

struct Settings {
  String ssid, pass, host, id, secret, apPass;
  bool   batteryFitted = true;
  float  batteryRatio  = 2.0f;
  BoardPin pins[BOARD_PINS];

  void begin();
  void saveWifi(const String& s, const String& p);
  void saveHost(const String& h);
  void saveIdentity(const String& i, const String& s);
  int  pin(const char* key) const;
  const char* reservedBy(int gpio) const;            // label of the board function on this pin, or nullptr
  String setPins(JsonObjectConst pins, JsonObjectConst hw);   // "" or why not
  void setScreen(int sda, int scl);
  void toJson(JsonDocument& doc) const;
  void forgetWifi();
 private:
  void savePins();
};
extern Settings settings;
String apName();
