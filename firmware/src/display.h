#pragma once
#include <Arduino.h>
#include "face.h"
// 1.3" SH1106 128x64 I2C screen. Every call is safe when no screen is connected.
namespace display {
  void begin();                                             // (re)start on the pins in settings
  bool ready();
  bool find();                                              // look for the screen on the free pins and save where it is
  void show(const String& title, const String& a, const String& b = "", const String& c = "");
  void scene(const face::Scene& s);                         // the face, call it all the time: it keeps its own pace
  void code(const String& code);                            // the pairing code, large
  void flash(const String& text, uint32_t ms = 2500);       // a short message over the current page
  void loop();
}
