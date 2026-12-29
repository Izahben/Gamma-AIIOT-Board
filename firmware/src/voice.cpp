#include "voice.h"
#include <ESP_I2S.h>
#include <Preferences.h>
#include <esp_partition.h>
#include <freertos/message_buffer.h>
#include "adpcm.h"
#include "settings.h"
#include "speaker.h"
extern "C" {
#include "esp_mn_iface.h"
#include "esp_mn_models.h"
#include "esp_mn_speech_commands.h"
#include "model_path.h"
}

namespace voice {
static constexpr int RATE = 16000;
// The wake word and how it may sound, in the speech model's own spelling: a as in "cat", n as in "father", c as in "cup".
// The app can change it; the server works out the sounds. "Hey" in front always works too.
static constexpr int WAYS = 3;
static String word = "Gamma", ways[WAYS] = {"GaMc", "GnMc", "GcMc"};
// How sure the model must be. Every word scores in its own range, so the pass mark comes with the word (measured with
// cloud/tools/voice-check.mjs). With "Hey" in front mistakes are rare, so less is enough.
static int   sensitivity = 2;
static float sure = 0.18f;
static const float STRICT[3] = {1.35f, 1.0f, 0.6f};          // sensitivity 1 to 3
static float passMark(bool hey) { return (hey ? min(0.05f, sure * 0.7f) : sure) * STRICT[sensitivity - 1]; }

static Preferences      nvs;
static bool             on = true;
static int              volume = 60;
static volatile bool    wake = false, stopTask = false, running = false;
static volatile uint32_t deafUntil = 0, wakes = 0;
static volatile int     level = 0;                          // loudness of the last second, 0-32767
static const char* volatile state = "starting";             // shown in the app
static volatile Job     job = WAKE_WORD;
static volatile bool    fresh = false;                      // the job changed: forget what was heard before
static volatile int     blockLoud = 0;                      // loudness of this moment
static MessageBufferHandle_t frames = nullptr;
static const esp_mn_iface_t* model = nullptr;
static model_iface_data_t*   ears  = nullptr;

// ---------------------------------------------------------------- microphone
#ifndef GAMMA_NO_RADIO
static I2SClass mic;
static bool openMic() {
  int sck = settings.pin("mic_sck"), ws = settings.pin("mic_ws"), sd = settings.pin("mic_sd");
  if (sck < 0 || ws < 0 || sd < 0) return false;
  mic.setPins(sck, ws, -1, sd);
  mic.setTimeout(200);
  return mic.begin(I2S_MODE_STD, RATE, I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_MONO, I2S_STD_SLOT_LEFT);
}
static void closeMic() { mic.end(); }
static bool listen(int16_t* out, int n) {
  static int32_t raw[512];
  static int32_t dc = 0;                                    // the microphone's resting value, tracked slowly
  if (mic.readBytes((char*)raw, n * 4) != (size_t)n * 4) return false;
  for (int i = 0; i < n; i++) {
    int32_t s = raw[i] >> 12;                               // INMP441: 24 bits, quiet, so keep more than the top 16
    dc += (s * 256 - dc) >> 9;
    out[i] = constrain(s - (dc >> 8), -32767, 32767);
  }
  return true;
}
#else
// The emulator has no microphone: it "hears" a recording that the test puts in the spare flash area.
static uint32_t at = 0, total = 0;
static volatile bool hold = false;                          // a recording marked so waits for playTape()
static const esp_partition_t* tape;
static bool openMic() {
  at = 0;
  tape = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, "spiffs");
  esp_partition_read(tape, 0, &total, 4);
  hold = total >> 31; total &= 0x7FFFFFFF;
  if (total > 2000000) { total = 0; hold = false; }
  return true;
}
static void closeMic() {}
static bool listen(int16_t* out, int n) {
  static bool said = false;
  // It stands still while the board thinks or speaks, so a recording needs no exact timing.
  if (hold || job == NOTHING || speaker::playing()) { for (int i = 0; i < n; i++) out[i] = (i & 7) - 4; vTaskDelay(pdMS_TO_TICKS(32)); return true; }
  if (at + n > total && total && !said) { said = true; Serial0.println("heard all"); }
  if (at + n > total) { memset(out, 0, n * 2); vTaskDelay(pdMS_TO_TICKS(32)); return true; }
  esp_partition_read(tape, 4 + at * 2, out, n * 2);
  at += n;
  vTaskDelay(job == SPEECH ? pdMS_TO_TICKS(32) : 1);
  return true;
}
void playTape() { hold = false; }
#endif

// ---------------------------------------------------------------- wake word

static bool loadModel() {
  if (ears) return true;
  srmodel_list_t* list = esp_srmodel_init("model");
  char* name = list ? esp_srmodel_filter(list, "mn7", ESP_MN_ENGLISH) : nullptr;
  if (!name) return false;                                  // flashed without the speech files
  model = esp_mn_handle_from_name(name);
  ears  = model->create(name, 10000);
  if (!ears) return false;
  esp_mn_commands_alloc(model, ears);
  return true;
}

// Ids 1-3 are the word alone, 4-6 with "Hey".
static bool loadWord() {
  esp_mn_commands_clear();
  for (int i = 0; i < WAYS; i++) {
    if (!ways[i].length()) continue;
    String tag = "WORD " + String((char)('A' + i));
    esp_mn_commands_phoneme_add(1 + i, tag.c_str(), ways[i].c_str());
    esp_mn_commands_phoneme_add(1 + WAYS + i, ("HEY " + tag).c_str(), ("hd " + ways[i]).c_str());
  }
  esp_mn_error_t* bad = esp_mn_commands_update();
  model->set_det_threshold(ears, 0.01f);
  return !bad || !bad->num;
}

static void task(void*) {
  running = true;
  if (!loadModel()) { state = "no speech files: flash the board again"; running = false; vTaskDelete(nullptr); return; }
  if (!loadWord())  { state = "cannot listen for that word: pick another"; running = false; vTaskDelete(nullptr); return; }
  if (!openMic())   { state = "microphone pins are not set"; running = false; vTaskDelete(nullptr); return; }
  state = "listening";
  static int16_t sound[512], pair[1024];
  static uint8_t frame[FRAME_BYTES];
  adpcm::State coder; int half = 0;
  if (!frames) frames = xMessageBufferCreate(24 * (FRAME_BYTES + 4));      // a second and a half
  uint32_t silentBlocks = 0, blocks = 0, sinceClean = 0;
  int64_t energy = 0; int peak = 0, quiet = 0, energyBlocks = 0;
  while (!stopTask) {
    if (!listen(sound, 512)) { state = "no answer from the microphone"; vTaskDelay(20); continue; }
    int lo = 32767, hi = -32768; int64_t e = 0;
    for (int i = 0; i < 512; i++) { lo = min<int>(lo, sound[i]); hi = max<int>(hi, sound[i]); e += (int32_t)sound[i] * sound[i]; }
    silentBlocks = hi - lo <= 2 ? silentBlocks + 1 : 0;     // a working microphone always hisses a little
    peak = max(peak, hi - lo); energy += e; energyBlocks++;
    if (++blocks % 32 == 0) {                               // about once a second
      level = (int)sqrtf((float)energy / (512.0f * energyBlocks)); energy = 0; energyBlocks = 0; peak = 0;
      state = silentBlocks > 60 ? "no sound from the microphone: check its wiring" : "listening";
    }
    blockLoud = (int)sqrtf((float)e / 512);
    if (fresh) { fresh = false; model->clean(ears); sinceClean = 0; half = 0; coder = {}; }
    if ((int32_t)(millis() - deafUntil) < 0) { model->clean(ears); sinceClean = 0; continue; }     // our own beep
    if (job == NOTHING) continue;
    if (job == SPEECH) {                                    // to the server, 64 ms at a time
      memcpy(pair + half * 512, sound, sizeof sound);
      if (half ^= 1) continue;
      adpcm::encode(coder, pair, 1024, frame);
      xMessageBufferSend(frames, frame, sizeof frame, 0);
      continue;
    }
    esp_mn_state_t s = model->detect(ears, sound);
    sinceClean++;
    if (s == ESP_MN_STATE_DETECTED) {
      esp_mn_results_t* r = model->get_results(ears);
#ifdef GAMMA_NO_RADIO
      Serial0.printf("RAW %u", at / 16); for (int i = 0; i < r->num; i++) Serial0.printf(" %d:%.2f", r->command_id[i], r->prob[i]); Serial0.println();
#endif
      int w = r->num ? r->command_id[0] : 0;          // only the best match counts
      if (w >= 1 && w <= 2 * WAYS && r->prob[0] >= passMark(w > WAYS)) {
        wakes = wakes + 1; wake = true;
#ifdef GAMMA_NO_RADIO
        Serial0.printf("WAKE at %u ms, way %d %.2f\n", at / 16, w, r->prob[0]);
#endif
      }
      model->clean(ears); sinceClean = 0;
    } else if (s == ESP_MN_STATE_TIMEOUT) {
      model->clean(ears); sinceClean = 0;
    }
    // Start afresh in a quiet moment, so that a word is not cut in two when the model's time runs out.
    quiet = e < 512LL * 150 * 150 ? quiet + 1 : 0;
    if (quiet > 30 && sinceClean > 100) { model->clean(ears); sinceClean = 0; }
  }
  closeMic();
  running = false;
  vTaskDelete(nullptr);
}

// ---------------------------------------------------------------- for the conversation

void listenFor(Job j) { if (j == SPEECH && job != SPEECH && frames) xMessageBufferReset(frames); fresh = true; job = j; }
bool nextFrame(uint8_t* out) { return frames && xMessageBufferReceive(frames, out, FRAME_BYTES, 0) == FRAME_BYTES; }
float loud() { return min(1.0f, blockLoud / 2500.0f); }
void beep() { deafUntil = millis() + 260; speaker::beep(volume); }

// ---------------------------------------------------------------- control

void begin() {
  static bool loaded = false;
  if (!loaded) {
    loaded = true;
    nvs.begin("gamma-voice", false);
    speaker::setVolume(constrain(nvs.getInt("vol", 60), 0, 100));
    on = nvs.getBool("on", true); sensitivity = constrain(nvs.getInt("sens", 2), 1, 3); volume = constrain(nvs.getInt("vol", 60), 0, 100);
    if (nvs.isKey("word")) { word = nvs.getString("word"); for (int i = 0; i < WAYS; i++) ways[i] = nvs.getString(("way" + String(i)).c_str(), ""); sure = nvs.getFloat("sure", 0.06f); }
  }
  stopTask = true;
  for (int i = 0; running && i < 100; i++) delay(10);
  stopTask = false;
  if (!on) { state = "off"; return; }
  if (!psramFound()) { state = "this chip has no PSRAM"; return; }
  state = "starting";
  xTaskCreatePinnedToCore(task, "ears", 12 * 1024, nullptr, 3, nullptr, 0);     // the other core keeps running the devices
}

String name() { return word; }
bool changed() { static const char* told = nullptr; const char* now = state; if (now == told) return false; told = now; return true; }
bool heard() { if (!wake) return false; wake = false; return true; }

String set(JsonObjectConst in) {
  int s = in["sensitivity"] | sensitivity, v = in["volume"] | volume;
  bool o = in["on"] | on;
  if (s < 1 || s > 3 || v < 0 || v > 100) return "That voice setting is not valid";
  bool louder = v != volume, restart = o != on;
  String next = in["word"] | "";
  JsonArrayConst sounds = in["sounds"];
  if (next.length()) {
    if (next.length() > 20 || !sounds.size() || sounds.size() > WAYS) return "That wake word is not valid";
    for (JsonVariantConst x : sounds) {
      String t = x | "";
      if (t.length() < 3 || t.length() > 30) return "That wake word is not valid";
      for (char c : t) if (!isalpha((unsigned char)c) && c != ' ') return "That wake word is not valid";
    }
  }
  sensitivity = s; volume = v; on = o;
  nvs.putInt("sens", s); nvs.putInt("vol", v); nvs.putBool("on", o);
  if (next.length()) {
    stopTask = true;                                         // the listening task reads these words
    for (int i = 0; running && i < 100; i++) delay(10);
    word = next; nvs.putString("word", word);
    sure = constrain(in["sure"] | 0.06f, 0.01f, 0.5f); nvs.putFloat("sure", sure);
    for (int i = 0; i < WAYS; i++) { ways[i] = sounds[i] | ""; nvs.putString(("way" + String(i)).c_str(), ways[i]); }
    restart = true;
  }
  if (restart) begin();
  speaker::setVolume(volume);
  if (louder) beep();                                        // so you hear the new volume
  return "";
}

void toJson(JsonDocument& doc) {
  JsonObject o = doc["voice"].to<JsonObject>();
  o["on"] = on; o["word"] = word; o["sensitivity"] = sensitivity; o["volume"] = volume;
  o["status"] = (const char*)state; o["level"] = level; o["wakes"] = wakes;
}
}
