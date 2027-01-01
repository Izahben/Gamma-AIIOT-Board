#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
// A new firmware without a cable. It comes over the link to the Gamma server that is already open, goes into the unused
// half of the program memory, and is checked before the board starts from it. If the new version cannot reach the server,
// the board goes back to the old one by itself.
namespace ota {
  String start(JsonObjectConst a);                         // version, size, sha256. "" or why not
  void   data(const uint8_t* frame, size_t len);           // [2, offset (4 bytes, low first), bytes...]
  void   failed(const String& why);
  void   linked();                                         // the server answered: this version works
  void   loop();
  bool   active();
  int    percent();
}
