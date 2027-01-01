// Draws the face on a computer: writes raw 128x64 frames to stdout for face_preview.py.
#include "../src/face.h"
#include <cstdio>
#include <cstdlib>
static uint8_t none(u8x8_t*, uint8_t, uint8_t, void*) { return 1; }
int main(int argc, char** argv) {
  u8g2_t g; u8g2_Setup_sh1106_i2c_128x64_noname_f(&g, U8G2_R0, none, none);
  uint32_t ms = 1000; int fps = 15, full = 250; const bool film = argc > 1;
  auto run = [&](face::Scene s, int frames, bool keep) {
    for (int i = 0; i < frames; i++, ms += 1000 / fps) {
      if (s.speaking || s.listening) s.loud = .5f + .5f * (((i * 7) % 10) / 10.0f - .5f);
      s.battery = film ? 72 : full; face::draw(&g, s, ms);
      if (!keep && i != frames - 1) continue;
      full -= 15;
      for (int y = 0; y < 64; y++) for (int x = 0; x < 128; x++) putchar(u8g2_GetBufferPtr(&g)[(y / 8) * 128 + x] >> (y & 7) & 1 ? 255 : 0);
    }
  };
  for (int m = 0; m < face::MOODS; m++) { face::Scene s; s.mood = (face::Mood)m; run(s, film ? 36 : 14, film); }
  face::Scene s; s.listening = true; s.foot = "Listening..."; run(s, film ? 30 : 14, film);
  s = {}; s.thinking = true; s.line1 = "What is the weather"; s.line2 = "like in Lagos?"; run(s, film ? 30 : 14, film);
  s = {}; s.speaking = true; s.mood = face::HAPPY; s.line1 = "It is sunny and 31"; s.line2 = "degrees in Lagos."; run(s, film ? 45 : 14, film);
  s = {}; s.foot = "Say \"Gamma\"  28.4 C"; run(s, film ? 30 : 14, film);
}
