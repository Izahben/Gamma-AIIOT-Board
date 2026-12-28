#pragma once
#include <initializer_list>
#include <math.h>
#include <stdint.h>
// Bosch BMP280 (temperature, pressure) and BME280 (also humidity) over I2C. The formulas are the ones in
// Bosch's datasheets. Bus needs: bool write(addr, reg, value), bool read(addr, reg, buf, len), void wait(ms).
template <class Bus> class Bme280 {
 public:
  bool   humid = false;          // true: BME280, false: BMP280
  float  tempC = 0, hPa = 0, humidity = NAN;

  // Look at both possible addresses. False when no BMP280 or BME280 answers.
  bool begin(Bus& b) {
    bus = &b;
    for (uint8_t a : {0x76, 0x77}) {
      uint8_t id = 0;
      if (!bus->read(a, 0xD0, &id, 1)) continue;
      if (id != 0x60 && (id < 0x56 || id > 0x58)) continue;
      addr = a;
      humid = id == 0x60;
      bus->write(addr, 0xE0, 0xB6);                       // reset, then wait until it has loaded its calibration
      uint8_t st = 1;
      for (int i = 0; i < 10 && (st & 1); i++) { bus->wait(3); if (!bus->read(addr, 0xF3, &st, 1)) st = 1; }
      if ((st & 1) || !calibration()) continue;
      return true;
    }
    addr = 0;
    return false;
  }

  // One measurement; the sensor sleeps in between, so it does not warm itself up.
  bool measure() {
    if (!addr) return false;
    if (humid && !bus->write(addr, 0xF2, 0x01)) return false;
    if (!bus->write(addr, 0xF4, 0x4D)) return false;      // temperature x2, pressure x4, measure once
    uint8_t st = 8;
    for (int i = 0; i < 20 && (st & 8); i++) { bus->wait(5); if (!bus->read(addr, 0xF3, &st, 1)) return false; }
    uint8_t d[8];
    if ((st & 8) || !bus->read(addr, 0xF7, d, humid ? 8 : 6)) return false;
    int32_t p = (d[0] << 12) | (d[1] << 4) | (d[2] >> 4), t = (d[3] << 12) | (d[4] << 4) | (d[5] >> 4);
    if (t == 0x80000 || t == 0 || t == 0xFFFFF) return false;   // nothing was measured
    double fine = 0, c = temperature(t, fine);
    if (c < -40 || c > 85) return false;                  // outside what the part can measure: a bad read
    tempC = c;
    hPa = pressure(p, fine) / 100;
    humidity = humid ? moisture((d[6] << 8) | d[7], fine) : NAN;
    return true;
  }

  double temperature(int32_t adc, double& fine) const {
    double a = (adc / 16384.0 - T1 / 1024.0) * T2, b = adc / 131072.0 - T1 / 8192.0;
    fine = a + b * b * T3;
    return fine / 5120.0;
  }
  double pressure(int32_t adc, double fine) const {       // Pa
    double a = fine / 2 - 64000, b = a * a * P[5] / 32768;
    b += a * P[4] * 2;
    b = b / 4 + P[3] * 65536.0;
    a = (P[2] * a * a / 524288 + P[1] * a) / 524288;
    a = (1 + a / 32768) * P1;
    if (a == 0) return 0;
    double p = (1048576.0 - adc - b / 4096) * 6250 / a;
    return p + (P[8] * p * p / 2147483648.0 + p * P[7] / 32768 + P[6]) / 16;
  }
  double moisture(int32_t adc, double fine) const {       // %
    double h = fine - 76800;
    h = (adc - (H4 * 64.0 + H5 / 16384.0 * h)) * (H2 / 65536.0 * (1 + H6 / 67108864.0 * h * (1 + H3 / 67108864.0 * h)));
    h *= 1 - H1 * h / 524288.0;
    return h < 0 ? 0 : h > 100 ? 100 : h;
  }

  uint16_t T1 = 0, P1 = 0;
  int16_t  T2 = 0, T3 = 0, P[9] = {};                     // P[1]..P[8] are dig_P2..dig_P9
  uint8_t  H1 = 0, H3 = 0;
  int16_t  H2 = 0, H4 = 0, H5 = 0;
  int8_t   H6 = 0;

 private:
  Bus*    bus = nullptr;
  uint8_t addr = 0;

  bool calibration() {
    uint8_t c[26], h[7];
    if (!bus->read(addr, 0x88, c, 26)) return false;
    auto u = [&](int i) { return (uint16_t)(c[i] | (c[i + 1] << 8)); };
    T1 = u(0); T2 = u(2); T3 = u(4); P1 = u(6);
    for (int i = 1; i < 9; i++) P[i] = u(6 + 2 * i);
    if (T1 == 0 || T1 == 0xFFFF || P1 == 0) return false;
    if (!humid) return true;
    H1 = c[25];
    if (!bus->read(addr, 0xE1, h, 7)) return false;
    H2 = h[0] | (h[1] << 8);
    H3 = h[2];
    H4 = (int8_t)h[3] * 16 + (h[4] & 15);
    H5 = (int8_t)h[5] * 16 + (h[4] >> 4);
    H6 = h[6];
    return true;
  }
};
