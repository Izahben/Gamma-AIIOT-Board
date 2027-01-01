#include "face.h"
#include <math.h>
#include <stdio.h>
#include <string.h>

namespace face {
static const char* NAMES[MOODS] = {"neutral", "happy", "laughing", "sad", "curious", "surprised", "angry", "love", "sleepy", "confused", "wink", "cool", "asleep"};
Mood parse(const char* name) {
  for (int i = 0; i < MOODS; i++) if (name && !strcmp(name, NAMES[i])) return (Mood)i;
  return NEUTRAL;
}

// What the face moves towards. Sizes in pixels.
struct Pose { float hl, hr, w, arc, slant, smile, mouth, lx, ly; };   // eye heights, eye width, ^-shape 0-1, brow slant, smile, mouth half width, look
static const Pose POSES[MOODS] = {
  /* neutral   */ {22, 22, 20, 0, 0, .45f, 8, 0, 0},
  /* happy     */ {18, 18, 22, 1, 0, 1.0f, 12, 0, 0},
  /* laughing  */ {16, 16, 23, 1, 0, 1.0f, 13, 0, 1},
  /* sad       */ {18, 18, 19, 0, -1, -.9f, 9, 0, 3},
  /* curious   */ {26, 17, 20, 0, 0, .15f, 5, 4, -2},
  /* surprised */ {29, 29, 23, 0, 0, 0, 4, 0, -1},
  /* angry     */ {17, 17, 22, 0, 1, -.7f, 9, 0, 1},
  /* love      */ {22, 22, 22, 0, 0, 1.0f, 10, 0, 0},
  /* sleepy    */ {7, 7, 22, 0, 0, .1f, 6, 0, 4},
  /* confused  */ {24, 12, 20, 0, 0, 0, 9, -3, 0},
  /* wink      */ {22, 18, 21, 0, 0, .9f, 11, 0, 0},
  /* cool      */ {22, 22, 20, 0, 0, .7f, 10, 0, 0},
  /* asleep    */ {3, 3, 22, 0, 0, .3f, 5, 0, 5},
};

static float ease(float from, float to, float k) { return from + (to - from) * k; }
static int   px(float v) { return (int)lroundf(v); }
static uint32_t noise(uint32_t n) { n ^= n << 13; n ^= n >> 17; n ^= n << 5; return n * 2654435761u; }

static void eye(u8g2_t* g, float cx, float cy, float w, float h, float arc, float slant, bool left) {
  if (h < 4) { u8g2_DrawBox(g, px(cx - w / 2), px(cy) - 1, px(w), 3); return; }
  int x = px(cx - w / 2), y = px(cy - h / 2), iw = px(w), ih = px(h), r = ih < 14 ? (ih - 1) / 2 : 6;
  if (arc > .5f) {                                                       // ^ : the upper rim of a circle
    for (int t = 0; t < 4; t++) for (int i = -iw / 2; i <= iw / 2; i++) {
      float k = (float)i / (iw / 2);
      u8g2_DrawVLine(g, px(cx) + i, px(cy + 5 - (1 - k * k) * ih * .62f) + t - 1, 2);
    }
    return;
  }
  if (r < 1) u8g2_DrawBox(g, x, y, iw, ih); else u8g2_DrawRBox(g, x, y, iw, ih, r);
  if (fabsf(slant) > .1f) {                                              // a brow cuts off the inner or outer corner
    int cut = px(fabsf(slant) * ih * .55f), inner = left ? x + iw : x - 1, outer = left ? x - 1 : x + iw;
    int low = slant > 0 ? inner : outer, high = slant > 0 ? outer : inner;
    u8g2_SetDrawColor(g, 0);
    u8g2_DrawTriangle(g, low, y - 1, low, y + cut, high, y - 1);
    u8g2_SetDrawColor(g, 1);
  }
}

static void heart(u8g2_t* g, int cx, int cy, int r) {
  u8g2_DrawDisc(g, cx - r / 2, cy - r / 3, r / 2 + 1, U8G2_DRAW_ALL);
  u8g2_DrawDisc(g, cx + r / 2, cy - r / 3, r / 2 + 1, U8G2_DRAW_ALL);
  u8g2_DrawTriangle(g, cx - r - 1, cy, cx + r + 2, cy, cx, cy + r + 2);
}

static void mouth(u8g2_t* g, float cx, float cy, float w, float smile, float open, bool wave, uint32_t ms) {
  if (open > .12f) {                                                     // talking
    int ry = px(1 + open * 6), rx = px(w * .75f);
    if (smile > .8f) { u8g2_DrawFilledEllipse(g, px(cx), px(cy) - 2, rx, ry + 2, U8G2_DRAW_LOWER_LEFT | U8G2_DRAW_LOWER_RIGHT); }
    else u8g2_DrawFilledEllipse(g, px(cx), px(cy), rx, ry, U8G2_DRAW_ALL);
    return;
  }
  for (int i = -px(w); i <= px(w); i++) {
    float k = i / w, y = wave ? sinf(i * .7f + ms * .006f) * 2 : smile * (1 - k * k) * 5 - smile * 2;
    u8g2_DrawVLine(g, px(cx) + i, px(cy + y), 2);
  }
}

static void letters(u8g2_t* g, const uint8_t* font, int x, int y, const char* t) { u8g2_SetFont(g, font); u8g2_DrawStr(g, x, y, t); }

void draw(u8g2_t* g, const Scene& s, uint32_t ms) {
  static Pose p = POSES[NEUTRAL];
  static float cy = 30, open = 0, blink = 1, bars = 0;
  static uint32_t last = 0, nextBlink = 2000, moodSince = 0, seed = 7;
  static Mood shown = NEUTRAL;
  float dt = last && ms - last < 500 ? (ms - last) / 1000.0f : .08f;
  last = ms;
  if (s.mood != shown) { shown = s.mood; moodSince = ms; nextBlink = ms + 90; }     // a blink hides the change
  uint32_t age = ms - moodSince;
  const float quick = 1 - expf(-dt * 11), slow = 1 - expf(-dt * 5), t = ms / 1000.0f;

  Pose to = POSES[s.mood];
  if (s.mood == SLEEPY) {                                                // eyes fall shut again and again, the head nods
    float nod = fmodf(age / 1000.0f, 3.2f) / 3.2f;
    to.hl = to.hr = nod < .7f ? 13 - 11 * nod / .7f : nod < .8f ? 2 : 12; to.ly = 1 + 7 * (nod < .8f ? nod : 0);
  }
  if (s.thinking) { to.lx = 6; to.ly = -4; to.smile = 0; to.mouth = 5; if (to.arc) { to.arc = 0; to.hl = to.hr = 20; } }
  else if (s.listening && (s.mood == NEUTRAL || s.mood == ASLEEP)) { to = POSES[NEUTRAL]; to.hl = to.hr = 25; }
  else if (s.mood == NEUTRAL && !s.speaking) {                           // looks around now and then
    uint32_t n = noise(ms / 2600 + 3); if (n % 3 == 0) { to.lx = (int)(n >> 8) % 7; to.ly = (int)(n >> 16) % 3; }
  }
  p.hl = ease(p.hl, to.hl, quick); p.hr = ease(p.hr, to.hr, quick); p.w = ease(p.w, to.w, quick); p.arc = ease(p.arc, to.arc, quick);
  p.slant = ease(p.slant, to.slant, quick); p.smile = ease(p.smile, to.smile, slow); p.mouth = ease(p.mouth, to.mouth, slow);
  p.lx = ease(p.lx, to.lx, slow); p.ly = ease(p.ly, to.ly, slow);
  open = ease(open, s.speaking ? s.loud : 0, 1 - expf(-dt * 22));
  bool captions = (s.line1 && *s.line1) || (s.line2 && *s.line2);
  cy = ease(cy, captions ? 17 : s.foot && *s.foot ? 24 : 28, slow);

  if ((int32_t)(ms - nextBlink) >= 0) { seed = noise(seed + ms); nextBlink = ms + 160 + 2200 + seed % 3600; }
  bool closing = (int32_t)(nextBlink - ms) > 0 && nextBlink - ms < 80;
  blink = ease(blink, closing && s.mood != ASLEEP ? .08f : 1, 1 - expf(-dt * 30));

  u8g2_ClearBuffer(g); u8g2_SetDrawColor(g, 1); u8g2_SetFontMode(g, 1);
  float shake = s.mood == ANGRY && age < 900 ? sinf(ms * .06f) * 2 : 0, bob = s.mood == LAUGHING ? fabsf(sinf(t * 9)) * 2 : s.mood == ASLEEP ? sinf(t * 1.6f) * 1.5f : 0;
  float ex = 64 + p.lx + shake, ey = cy + p.ly * .8f - 2 + bob, gap = 21, squeeze = captions ? .82f : 1;
  float hl = p.hl * squeeze * blink, hr = p.hr * squeeze * blink;

  if (s.mood == LOVE && !s.thinking) {
    int r = px((8 + sinf(t * 6) * 1.5f) * squeeze);
    heart(g, px(ex - gap), px(ey), r); heart(g, px(ex + gap), px(ey), r);
  } else if (s.mood == COOL) {
    float drop = age < 500 ? (500 - age) * .06f : 0; int y = px(ey - 8 - drop);
    u8g2_DrawBox(g, px(ex - 36), y, 73, 3);
    u8g2_DrawRBox(g, px(ex - 33), y, 28, 16, 5); u8g2_DrawRBox(g, px(ex + 5), y, 28, 16, 5);
    u8g2_SetDrawColor(g, 0);
    int glint = (ms / 40) % 90; for (int k = 0; k < 2; k++) for (int side = 0; side < 2; side++) { int gx = glint + k * 3; if (gx < 16) u8g2_DrawLine(g, px(ex - 28 + side * 38) + gx + 5, y + 4, px(ex - 28 + side * 38) + gx, y + 12); }
    u8g2_SetDrawColor(g, 1);
  } else {
    eye(g, ex - gap, ey, p.w, hl, p.arc, p.slant, true);
    if (s.mood == WINK && age > 250 && age < 1800) eye(g, ex + gap, ey, p.w, 12, 1, 0, false);
    else eye(g, ex + gap, ey, p.w, hr, p.arc, p.slant, false);
  }
  float my = cy + (captions ? 14 : 19) + bob;
  if (s.mood == SURPRISED && open < .12f) u8g2_DrawFilledEllipse(g, px(64 + shake), px(my), 4, 4, U8G2_DRAW_ALL);
  else mouth(g, 64 + p.lx * .5f + shake, my, p.mouth, p.smile, s.mood == LAUGHING && !s.speaking ? .5f + .3f * sinf(t * 9) : open, s.mood == CONFUSED, ms);

  // ---- little extras beside the face
  if (s.mood == ASLEEP || s.mood == SLEEPY) {
    for (int i = 0; i < 3; i++) {
      float k = fmodf(t * .45f + i / 3.0f, 1); int x = px(98 + k * 18 + sinf(t * 2 + i) * 2), y = px(cy + 2 - k * 20);
      if (y > 6) letters(g, k < .35f ? u8g2_font_4x6_tr : k < .7f ? u8g2_font_6x10_tr : u8g2_font_9x15B_tr, x, y, "z");
    }
  } else if ((s.mood == CURIOUS || s.mood == CONFUSED) && !s.thinking) letters(g, u8g2_font_10x20_tr, 112, px(18 + sinf(t * 4) * 2), "?");
  else if (s.mood == SURPRISED) { letters(g, u8g2_font_10x20_tr, 112, 18, "!"); letters(g, u8g2_font_10x20_tr, 6, s.battery < 0 ? 18 : 30, "!"); }
  else if (s.mood == SAD) { float k = fmodf(t * .7f, 1); int y = px(ey + 9 + k * 14); u8g2_DrawDisc(g, px(ex - gap - 8), y, 2, U8G2_DRAW_ALL); u8g2_DrawPixel(g, px(ex - gap - 8), y - 3); }
  else if (s.mood == HAPPY) for (int i = 0; i < 2; i++) { int x = i ? 116 : 11, y = i ? 10 : 22, r = 1 + (ms / 220 + i * 2) % 4; u8g2_DrawHLine(g, x - r, y, 2 * r + 1); u8g2_DrawVLine(g, x, y - r, 2 * r + 1); }
  if (s.thinking) for (int i = 0; i < 3; i++) u8g2_DrawDisc(g, 104 + i * 8, px(8 - (((ms / 220) % 4) == (uint32_t)i ? 2 : 0)), ((ms / 220) % 4) == (uint32_t)i ? 2 : 1, U8G2_DRAW_ALL);
  bars = ease(bars, s.listening ? 1 : 0, slow);
  if (bars > .2f) for (int i = 0; i < 4; i++) {                          // sound waves on both sides, moving with the voice
    int h = px((2 + (3 + 13 * s.loud) * fabsf(sinf(t * 7 + i * 1.3f))) * bars);
    u8g2_DrawBox(g, 13 - i * 4, px(cy) - h / 2, 2, h); u8g2_DrawBox(g, 113 + i * 4, px(cy) - h / 2, 2, h);
  }

  // ---- battery, top left. Nearly empty: the picture blinks, the number stays.
  if (s.battery >= 0) {
    char n[6]; snprintf(n, sizeof n, "%d%%", s.battery > 100 ? 100 : s.battery);
    u8g2_SetFont(g, u8g2_font_4x6_tr);
    int w = u8g2_GetStrWidth(g, n);
    u8g2_SetDrawColor(g, 0); u8g2_DrawBox(g, 0, 0, 16 + w, 8); u8g2_SetDrawColor(g, 1);
    if (s.battery > 15 || (ms / 500) % 2) {
      u8g2_DrawFrame(g, 0, 0, 12, 7); u8g2_DrawBox(g, 12, 2, 1, 3);
      int fill = (s.battery * 8 + 50) / 100; if (fill > 8) fill = 8; if (fill) u8g2_DrawBox(g, 2, 2, fill, 3);
    }
    u8g2_DrawStr(g, 15, 6, n);
  }

  // ---- words
  u8g2_SetFont(g, u8g2_font_6x10_tf);
  const char* words[2] = {s.line1, s.line2};
  if (captions) {
    u8g2_SetDrawColor(g, 0); u8g2_DrawBox(g, 0, 42, 128, 22); u8g2_SetDrawColor(g, 1);
    for (int i = 0; i < 2; i++) if (words[i]) u8g2_DrawStr(g, (128 - (int)u8g2_GetStrWidth(g, words[i])) / 2, 51 + i * 11, words[i]);
  } else if (s.foot && *s.foot) {
    u8g2_SetFont(g, u8g2_font_5x7_tf);
    u8g2_DrawStr(g, (128 - (int)u8g2_GetStrWidth(g, s.foot)) / 2, 63, s.foot);
  }
}
}
