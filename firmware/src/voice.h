#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
// The board's ears and beeps: waits for the wake word on the chip itself. No sound leaves the board.
namespace voice {
  void   begin();                                          // also after the pins changed
  bool   heard();                                          // true once each time the wake word was said
  void   beep();
  String name();                                           // the wake word
  bool   changed();                                        // the status is new (for example: no sound from the microphone)
  String set(JsonObjectConst in);                          // {on, sensitivity 1-3, volume 0-100, word, sounds[]}: "" or why not
  void   toJson(JsonDocument& doc);                        // doc["voice"]
}
