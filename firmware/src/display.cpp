#include "display.h"
#include <U8g2lib.h>
#include <Wire.h>
#include "device_store.h"
#include "settings.h"

extern DeviceStore devices;

namespace display {
static U8G2_SH1106_128X64_NONAME_F_HW_I2C* oled = nullptr;
static String page[4];
static bool   isCode = false, isFace = false;
static uint32_t flashUntil = 0;

static bool present(int addr) { Wire.beginTransmission(addr); return Wire.endTransmission() == 0; }

void begin() {
  if (oled) { delete oled; oled = nullptr; }
  Wire.end();
  int sda = settings.pin("oled_sda"), scl = settings.pin("oled_scl");
  if (sda < 0 || scl < 0 || devices.uses(sda) || devices.uses(scl)) return;
  Wire.begin(sda, scl, 400000);
  Wire.setTimeOut(20);
  int addr = present(0x3C) ? 0x3C : present(0x3D) ? 0x3D : 0;
  if (!addr) { Wire.end(); return; }
  oled = new U8G2_SH1106_128X64_NONAME_F_HW_I2C(U8G2_R0, U8X8_PIN_NONE, scl, sda);
  oled->setI2CAddress(addr * 2);
  oled->begin();
  oled->setContrast(200);
}

bool ready() { return oled != nullptr; }

static void center(const char* text, int y) { oled->drawStr((128 - oled->getStrWidth(text)) / 2, y, text); }

static void draw() {
  if (!oled || isFace) return;
  oled->clearBuffer();
  oled->setFontMode(0);
  oled->setDrawColor(1);
  if (isCode) {
    oled->setFont(u8g2_font_6x10_tf);
    center("Enter in the Gamma app", 9);
    oled->setFont(u8g2_font_9x18B_tf);
    center(page[0].substring(0, 9).c_str(), 32);            // XXXX-XXXX
    center(page[0].substring(10).c_str(), 52);              // XXXX-XXXX
  } else {
    oled->setFont(u8g2_font_9x18B_tf);
    center(page[0].c_str(), 14);
    oled->setFont(u8g2_font_6x10_tf);
    for (int i = 1; i < 4; i++) center(page[i].c_str(), 16 + i * 14);
  }
  oled->sendBuffer();
}

void show(const String& title, const String& a, const String& b, const String& c) {
  if (!isCode && !isFace && page[0] == title && page[1] == a && page[2] == b && page[3] == c) return;
  isCode = isFace = false;
  page[0] = title; page[1] = a; page[2] = b; page[3] = c;
  if (!flashUntil) draw();
}

void code(const String& c) {
  if (isCode && !isFace && page[0] == c) return;
  isCode = true; isFace = false;
  page[0] = c;
  if (!flashUntil) draw();
}

void scene(const face::Scene& s) {
  static uint32_t last = 0;
  static uint8_t shown[1024];
  isFace = true;
  if (!oled || flashUntil || millis() - last < 70) return;                // 14 pictures a second
  last = millis();
  face::draw(oled->getU8g2(), s, last);
  if (!memcmp(shown, oled->getBufferPtr(), sizeof shown)) return;         // sending takes 25 ms: skip it when nothing moved
  memcpy(shown, oled->getBufferPtr(), sizeof shown);
  oled->sendBuffer();
}

void flash(const String& text, uint32_t ms) {
  if (!oled) return;
  oled->clearBuffer();
  oled->setFont(u8g2_font_7x14B_tf);
  String line; int y = 24;                                  // simple word wrap, 18 characters a line
  String rest = text + " ";
  while (rest.length() && y < 64) {
    int sp = rest.indexOf(' ');
    String word = rest.substring(0, sp);
    rest = rest.substring(sp + 1);
    if (line.length() && line.length() + 1 + word.length() > 18) { center(line.c_str(), y); y += 16; line = ""; }
    line += (line.length() ? " " : "") + word;
  }
  if (y < 64) center(line.c_str(), y);
  oled->sendBuffer();
  flashUntil = millis() + ms;
}

void loop() {
  if (flashUntil && (int32_t)(millis() - flashUntil) >= 0) { flashUntil = 0; draw(); }
}

// ---- finding the screen ----
// Screen modules carry pull-up resistors, so their two pins stay HIGH even against the chip's weak
// pull-down. Only such pins are tried, and they are only ever pulled low or released, never driven high.
static void low(int p)  { digitalWrite(p, LOW); pinMode(p, OUTPUT_OPEN_DRAIN); }
static void rel(int p)  { pinMode(p, INPUT_PULLUP); }

static bool probe(int sda, int scl, int addr) {
  rel(sda); rel(scl); delayMicroseconds(10);
  low(sda); delayMicroseconds(5); low(scl);
  uint8_t byte = addr << 1;
  for (int i = 7; i >= 0; i--) {
    if (byte & (1 << i)) rel(sda); else low(sda);
    delayMicroseconds(5); rel(scl); delayMicroseconds(5); low(scl);
  }
  rel(sda); delayMicroseconds(5); rel(scl); delayMicroseconds(5);
  bool ack = digitalRead(sda) == LOW;
  low(scl); low(sda); delayMicroseconds(5); rel(scl); delayMicroseconds(5); rel(sda);
  return ack;
}

bool find() {
  if (oled) { delete oled; oled = nullptr; }
  Wire.end();
  int pulled[49], n = 0;
  for (int g = 1; g <= 48; g++) {
    if (DeviceStore::pinBlockReason(g) || devices.uses(g) || g == 45 || g == 46) continue;
    pinMode(g, INPUT_PULLDOWN);
    delayMicroseconds(300);
    if (digitalRead(g) == HIGH) pulled[n++] = g;
    pinMode(g, INPUT);
  }
  for (int i = 0; i < n; i++) {
    for (int j = 0; j < n; j++) {
      if (i == j) continue;
      for (int addr : {0x3C, 0x3D}) {
        if (!probe(pulled[i], pulled[j], addr) || !probe(pulled[i], pulled[j], addr)) continue;
        if (probe(pulled[i], pulled[j], 0x15)) continue;    // answers to everything: that is not a screen
        settings.setScreen(pulled[i], pulled[j]);
        begin();
        if (ready()) { draw(); return true; }
      }
    }
  }
  begin();
  return false;
}
}
