#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
// The outbound link to the Gamma server (WSS, see docs/PROTOCOL.md).
namespace cloud {
  void begin();
  void restart();                       // after the host or identity changed
  void loop();
  bool online();
  bool paired();
  String pairingCode();                 // "" when linked or not available yet
  String boardName();
  void pushState();                     // send the state soon
  void event(const String& name, const String& text);
}
void buildState(JsonDocument& doc);     // main.cpp
