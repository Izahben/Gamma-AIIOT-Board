#pragma once
#include <stdint.h>
#include <clib/u8g2.h>
// Gamma's face: two eyes and a mouth that move from one expression to the next. Plain drawing code without
// Arduino, so firmware/test/face_preview.cpp can render the same pictures on a computer.
namespace face {
enum Mood : uint8_t { NEUTRAL, HAPPY, LAUGHING, SAD, CURIOUS, SURPRISED, ANGRY, LOVE, SLEEPY, CONFUSED, WINK, COOL, ASLEEP, MOODS };
Mood parse(const char* name);               // the names used by the server; unknown is NEUTRAL

struct Scene {
  Mood  mood = NEUTRAL;
  bool  listening = false, thinking = false, speaking = false;
  float loud = 0;                           // 0-1: the voice while speaking, the microphone while listening
  const char* line1 = nullptr;              // captions under the face, 21 letters each
  const char* line2 = nullptr;
  const char* foot  = nullptr;              // small text at the bottom when there are no captions
  int battery = -1;                         // 0-100 in the top left corner, -1 for none
};
void draw(u8g2_t* g, const Scene& s, uint32_t ms);
}
