#include "battery.h"
#include "battery_math.h"
#include "cloud.h"
#include "settings.h"

namespace battery {
static const int N = 12;
static int      mv[N], up = 0, down = 0, shown = -1;
static float    volts = 0;
static const char* status = "";
static uint32_t lastRead = 0, lastPush = 0, lastProbe = 0;
static bool     pending = false;

static int pin() { int p = settings.pin("batt_adc"); return settings.batteryFitted && p >= 1 && p <= 10 ? p : -1; }

static void sample(int p) {
#ifdef GAMMA_NO_RADIO     // the emulator has no ADC: pretend a cell at 3.92 V
  for (int& x : mv) x = 1960;
  up = 2610; down = 880;
#else
  while (lastProbe && millis() - lastProbe < 80) delay(2);        // a capacitor on the pin needs time after the last probe
  analogReadMilliVolts(p);
  for (int& x : mv) { x = analogReadMilliVolts(p); delay(1); }
  pinMode(p, INPUT_PULLUP);   delay(4); up   = analogReadMilliVolts(p);
  pinMode(p, INPUT_PULLDOWN); delay(4); down = analogReadMilliVolts(p);
  pinMode(p, INPUT);
  lastProbe = millis();
#endif
}

void begin() { shown = -1; status = ""; volts = 0; lastRead = 0; if (pin() > 0) pinMode(pin(), INPUT); }

void loop(bool busy) {
  int p = pin();
  if (p > 0 && !busy && (!lastRead || millis() - lastRead > 5000)) {
    lastRead = millis();
    sample(p);
    Level now = judge(mv, N, up, down, settings.batteryRatio);
    bool was = shown >= 0;
    if (now.percent < 0) { volts = now.volts; if (shown != -1) pending = true; shown = -1; }
    else {
      volts = was ? volts + (now.volts - volts) * .2f : now.volts;      // the voltage dips when the board works hard
      int level = percentFromVolts(volts);
      if (!was || abs(level - shown) >= 2 || (level != shown && (level == 100 || level == 0))) { shown = level; pending = true; }   // no flicker between two numbers
    }
    if (strcmp(status, now.status)) { status = now.status; pending = true; }
  }
  if (pending && (!lastPush || millis() - lastPush > 20000)) { pending = false; lastPush = millis(); cloud::pushState(); }
}

int percent() { return pin() > 0 ? shown : -1; }

void toJson(JsonDocument& doc) {
  if (pin() < 0 || !status[0]) { doc["battery"] = nullptr; return; }
  JsonObject o = doc["battery"].to<JsonObject>();
  o["status"] = status;
  o["volts"]  = roundf(volts * 100) / 100;
  if (shown >= 0) o["percent"] = shown;
}

void raw(JsonObject out) {
  int p = pin();
  out["fitted"] = p > 0;
  if (p < 0) return;
  sample(p);
  out["ratio"] = settings.batteryRatio;
  JsonArray s = out["samplesMv"].to<JsonArray>();
  for (int x : mv) s.add(x);
  out["probe"]["upMv"]   = up;
  out["probe"]["downMv"] = down;
}
}
