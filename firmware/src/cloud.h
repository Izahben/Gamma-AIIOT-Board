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
  String problem();                     // why the last try failed, for the screen (21 letters a line), "" while fine
  String problemHint();
  uint32_t tries();
  String address();                     // the server address in use
#ifdef GAMMA_NO_RADIO
  void blockUsualAddress();             // for the automatic test
#endif
  void pushState();                     // send the state soon
  void event(const String& name, const String& text);
}
void buildState(JsonDocument& doc);     // main.cpp
