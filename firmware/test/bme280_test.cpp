// Runs on a computer:  g++ -std=c++17 -o /tmp/t firmware/test/bme280_test.cpp && /tmp/t
// Checks the maths against the worked example in Bosch's BMP280 datasheet, and the driver against a fake chip.
#include <cassert>
#include <cstdio>
#include <cstring>
#include "../src/bme280.h"
struct Fake {
  uint8_t reg[256] = {}, addr = 0x77; bool plugged = true;
  bool write(uint8_t a, uint8_t r, uint8_t v) { if (!plugged || a != addr) return false; reg[r] = v; return true; }
  bool read(uint8_t a, uint8_t r, uint8_t* o, size_t n) { if (!plugged || a != addr) return false; memcpy(o, reg + r, n); return true; }
  void wait(int) {}
  void put16(int r, int v) { reg[r] = v; reg[r + 1] = v >> 8; }
  void put20(int r, int v) { reg[r] = v >> 12; reg[r + 1] = v >> 4; reg[r + 2] = v << 4; }
};
int main() {
  Fake f; Bme280<Fake> s;
  int cal[] = {27504, 26435, -1000, 36477, -10685, 3024, 2855, 140, -7, 15500, -14600, 6000};
  for (int i = 0; i < 12; i++) f.put16(0x88 + 2 * i, cal[i]);
  f.put20(0xF7, 415148); f.put20(0xFA, 519888);
  f.reg[0xD0] = 0x58;
  assert(s.begin(f) && !s.humid && s.measure());
  printf("BMP280 %.2f C  %.2f hPa\n", s.tempC, s.hPa);
  assert(fabs(s.tempC - 25.08) < 0.01 && fabs(s.hPa - 1006.53) < 0.02 && std::isnan(s.humidity));
  // BME280 with typical humidity calibration, including the split 12-bit values: H4 = 313, H5 = 50
  f.reg[0xD0] = 0x60; f.reg[0xA1] = 75; f.put16(0xE1, 370); f.reg[0xE3] = 0; f.reg[0xE4] = 313 >> 4; f.reg[0xE5] = (313 & 15) | ((50 & 15) << 4); f.reg[0xE6] = 50 >> 4; f.reg[0xE7] = 30;
  f.reg[0xFD] = 30000 >> 8; f.reg[0xFE] = 30000 & 255;
  assert(s.begin(f) && s.humid && s.H4 == 313 && s.H5 == 50 && s.measure());
  printf("BME280 %.2f C  %.1f %%\n", s.tempC, s.humidity);
  assert(s.humidity > 45 && s.humidity < 65);
  f.put20(0xFA, 0x80000); assert(!s.measure());            // the chip's "not measured" value is never shown as a temperature
  f.plugged = false; assert(!s.measure() && !s.begin(f));  // unplugged
  f.plugged = true; f.reg[0xD0] = 0x55; assert(!s.begin(f));   // some other chip
  puts("ok");
}
