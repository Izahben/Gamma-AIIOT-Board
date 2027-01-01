#pragma once
#include <math.h>
// From millivolts at the pin to a battery level. No Arduino here, so it can be tested on a computer.
// The same rules and the same curve as cloud/src/battery.js, so the screen, the app and the AI agree.
namespace battery {
struct Level { const char* status; int percent; float volts; };     // percent is -1 unless status is "ok"

inline int percentFromVolts(float v) {
  static const float C[][2] = {{4.20f, 100}, {4.15f, 95}, {4.11f, 90}, {4.08f, 85}, {4.02f, 80}, {3.98f, 75}, {3.95f, 70}, {3.91f, 65}, {3.87f, 60}, {3.85f, 55}, {3.84f, 50},
    {3.82f, 45}, {3.80f, 40}, {3.79f, 35}, {3.77f, 30}, {3.75f, 25}, {3.73f, 20}, {3.71f, 15}, {3.69f, 10}, {3.61f, 5}, {3.27f, 0}};
  const int n = sizeof C / sizeof C[0];
  if (v >= C[0][0]) return 100;
  for (int i = 0; i + 1 < n; i++) if (v >= C[i + 1][0]) return (int)lroundf(C[i + 1][1] + (v - C[i + 1][0]) / (C[i][0] - C[i + 1][0]) * (C[i][1] - C[i + 1][1]));
  return 0;
}

// up and down: what the pin reads with the chip's own pull-up and pull-down on. An unconnected pin follows them.
inline Level judge(const int* mv, int n, int up, int down, float ratio) {
  float mean = 0, var = 0;
  for (int i = 0; i < n; i++) mean += mv[i];
  mean /= n;
  for (int i = 0; i < n; i++) var += (mv[i] - mean) * (mv[i] - mean);
  float volts = mean * ratio / 1000;
  const char* s = up - down > 3000 ? "floating" : sqrtf(var / n) > 80 ? "unstable" : volts < 2 ? "no_battery" : volts < 2.5f ? "too_low" : volts > 4.5f ? "too_high" : "ok";
  return {s, s[0] == 'o' ? percentFromVolts(volts) : -1, volts};
}
}
