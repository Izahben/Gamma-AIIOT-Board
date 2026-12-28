#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
// The temperature sensor: one BMP280 or BME280 on I2C, with a name the user gives it.
// It shares the screen's two wires, or uses its own pins (sensor_sda and sensor_scl in settings).
namespace climate {
  void begin();                                          // also call after pins change or the screen restarts
  String set(const String& name, int sda, int scl);      // -1, -1 = the screen's wires. "" or why not
  void remove();
  bool configured();
  void loop();
  bool readNow();                                        // measure at this moment
  void toJson(JsonDocument& doc);                        // doc["climate"], or null when there is none
  String line();                                         // for the screen, for example "28.4 C  61 %"
}
