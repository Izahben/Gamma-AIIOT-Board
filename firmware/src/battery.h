#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
// The battery level, from a voltage divider on the batt_adc pin (GPIO 1 unless changed in the app).
namespace battery {
  void begin();                        // also call after the pins change
  void loop(bool busy);                // busy: somebody is talking to the board, measure later
  int  percent();                      // 0-100, or -1 when there is no battery to show
  void toJson(JsonDocument& doc);      // doc["battery"], or null when no divider is set up
  void raw(JsonObject out);            // measured now, for the AI: see docs/PROTOCOL.md
}
