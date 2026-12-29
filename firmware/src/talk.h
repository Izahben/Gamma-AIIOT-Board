#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
#include "face.h"
// A spoken conversation: sends the microphone to the server, plays the answer, and says what the screen shows.
namespace talk {
  void wake();                                             // the wake word was said
  void message(JsonDocument& m);                           // "talk", "cap" and "face" messages from the server
  void audio(const uint8_t* frame, size_t len);            // the answer's voice
  void loop();
  bool active();                                           // a conversation is going on
  bool scene(face::Scene& s);                              // what to draw; false: nothing special
}
