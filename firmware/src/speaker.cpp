#include "speaker.h"
#include <ESP_I2S.h>
#include "adpcm.h"
#include "settings.h"

namespace speaker {
static constexpr int RATE = 16000;
static constexpr uint32_t ROOM = 1024 * 1024;               // two minutes of speech
static uint8_t* ring = nullptr;
static volatile uint32_t head = 0, tail = 0;                // bytes ever written and read
static volatile uint32_t in = 0, out = 0;                   // frames
static volatile bool last = false, busy = false, drop = false, beeping = false;
static volatile float level = 0;
static volatile int volume = 60;

void setVolume(int v) { volume = v; }
uint32_t added() { return in; }
uint32_t heard() { return out; }
bool  playing() { return busy; }
float loud() { return level; }

static void put(const uint8_t* d, size_t n) { for (size_t i = 0; i < n; i++) ring[(head + i) % ROOM] = d[i]; head = head + n; }
static void take(uint8_t* d, size_t n) { for (size_t i = 0; i < n; i++) d[i] = ring[(tail + i) % ROOM]; tail = tail + n; }

#ifndef GAMMA_NO_RADIO
static bool open(I2SClass& amp) {
  int bclk = settings.pin("amp_bclk"), lrc = settings.pin("amp_lrc"), din = settings.pin("amp_din");
  if (bclk < 0 || lrc < 0 || din < 0) return false;
  amp.setPins(bclk, lrc, din);
  return amp.begin(I2S_MODE_STD, RATE, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO);
}
#endif

static void task(void*) {
  static int16_t pcm[4096], both[512];
  static uint8_t frame[2052];
#ifndef GAMMA_NO_RADIO
  I2SClass amp;
  bool sound = open(amp);
#endif
  uint32_t began = millis();
  while (!drop && in < 4 && !last && millis() - began < 1500) vTaskDelay(5);      // a quarter of a second in hand first
  uint32_t dry = 0;
  while (!drop) {
    if (tail == head) {
      if (last) break;
      if (!dry) dry = millis();
      if (millis() - dry > 20000) break;                    // the server went away
      level = 0; vTaskDelay(5); continue;
    }
    dry = 0;
    uint8_t size[2]; take(size, 2);
    size_t n = size[0] | size[1] << 8; take(frame, n);
    int count = adpcm::decode(frame, n, pcm, 4096);
    float gain = powf(volume / 100.0f, 1.5f) * 1.3f, sum = 0;
    for (int i = 0; i < count; i++) sum += (float)pcm[i] * pcm[i];
    level = count ? min(1.0f, sqrtf(sum / count) / 5000) : 0;
#ifndef GAMMA_NO_RADIO
    for (int i = 0; sound && i < count && !drop; i += 256) {
      int k = min(256, count - i);
      for (int j = 0; j < k; j++) both[j * 2] = both[j * 2 + 1] = constrain((int)(pcm[i + j] * gain), -32767, 32767);
      amp.write((uint8_t*)both, k * 4);
    }
    if (!sound) vTaskDelay(pdMS_TO_TICKS(count * 1000 / RATE));                   // no amplifier: keep the captions in time
#else
    (void)gain; (void)both;
    vTaskDelay(pdMS_TO_TICKS(count * 1000 / RATE));
#endif
    out = out + 1;
  }
  level = 0;
#ifndef GAMMA_NO_RADIO
  if (sound) {
    memset(both, 0, sizeof both);
    for (int i = 0; i < 8; i++) amp.write((uint8_t*)both, sizeof both);           // push the end out of the driver's buffer
    amp.end();
  }
#endif
  tail = head; drop = false; busy = false;
  vTaskDelete(nullptr);
}

bool add(const uint8_t* f, size_t len) {
  if (len < 5 || len > 2052) return false;
  if (!ring) ring = (uint8_t*)ps_malloc(ROOM);
  if (!ring || head - tail + len + 2 > ROOM) return false;
  if (!busy) {
    for (int i = 0; beeping && i < 60; i++) delay(5);
    head = 0; tail = 0; in = 0; out = 0; last = false; drop = false; busy = true;
    if (xTaskCreatePinnedToCore(task, "speaker", 6144, nullptr, 5, nullptr, 1) != pdPASS) { busy = false; return false; }
  }
  uint8_t size[2] = {(uint8_t)len, (uint8_t)(len >> 8)};
  put(size, 2); put(f, len);
  in = in + 1;
  return true;
}
void finish() { last = true; }
void stop() {
  if (!busy) return;
  drop = true;
  for (int i = 0; busy && i < 60; i++) delay(5);
}

void beep(int vol) {
#ifndef GAMMA_NO_RADIO
  if (!vol || beeping || busy) return;
  beeping = true;
  static int loudness; loudness = vol;
  if (xTaskCreate([](void*) {
    I2SClass amp;
    if (open(amp)) {
      static int16_t both[256 * 2];
      const int length = RATE * 16 / 100;                   // two rising notes, then silence to empty the buffer
      for (int i = 0; i < length + 2048; i += 256) {
        for (int k = 0; k < 256; k++) {
          int t = i + k, half = length / 2, note = t % half;
          float fade = t >= length ? 0 : min(1.0f, min(note / 120.0f, (half - note) / 400.0f));
          both[k * 2] = both[k * 2 + 1] = (int16_t)(sinf(2 * PI * (t < half ? 660 : 990) * t / RATE) * fade * loudness * 120);
        }
        amp.write((uint8_t*)both, sizeof both);
      }
      amp.end();
    }
    beeping = false;
    vTaskDelete(nullptr);
  }, "beep", 6144, nullptr, 4, nullptr) != pdPASS) beeping = false;
#endif
}
}
