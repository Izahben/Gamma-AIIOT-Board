#pragma once
#include <Arduino.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include <vector>

struct Device {
  uint8_t gpio;
  String  name;
  String  type;   // "led", "relay", "servo", "button" or "switch"
  bool    on;
  int     angle;  // servo only, 0-180 (not saved: servos start at SERVO_DEFAULT_ANGLE)
  String  action = "none";  // button / switch: none, toggle, on, off or follow
  int     target = -1;      // button / switch: GPIO of the LED or relay it controls
};

// Owns the configured devices: validates, drives the GPIOs, persists to NVS.
class DeviceStore {
 public:
  void begin();

  // Each returns "" on success, otherwise a human-readable error.
  String upsert(int gpio, String name, const String& type, String action = "none", int target = -1);
  String remove(int gpio);
  String setState(int gpio, int state);   // 0 = off, 1 = on, -1 = toggle (LED / relay)
  String setAngle(int gpio, int angle);   // servo only, 0-180

  // Read buttons and switches. Call every few ms. onInput gets a sentence such as "Door was pressed".
  void pollInputs(void (*onInput)(const String& type, const String& text));
  bool uses(int gpio);
  // Set by the owner: returns a name if a pin belongs to the board itself (mic, screen...).
  const char* (*reservedPin)(int gpio) = nullptr;

  void toJson(JsonDocument& doc);   // fills doc["devices"]

  // nullptr if the GPIO can be used, otherwise the reason it can't.
  static const char* pinBlockReason(int gpio);

 private:
  std::vector<Device> devices_;
  Preferences prefs_;
  SemaphoreHandle_t lock_ = xSemaphoreCreateRecursiveMutex();   // web, cloud and input tasks all use this
  struct Input { uint8_t gpio; bool raw; uint32_t since; };
  std::vector<Input> inputs_;

  Device* find(int gpio);
  void drive(const Device& d);
  void load();
  void save();
};
