#include "ota.h"
#include <esp_ota_ops.h>
#include <mbedtls/sha256.h>
#include "battery.h"
#include "cloud.h"
#include "config.h"
#include "talk.h"
#include "voice.h"

// Arduino would approve a new version as soon as it starts. Wait instead until it has reached the server, see linked().
extern "C" bool verifyRollbackLater() { return true; }

namespace ota {
static const uint32_t ASK = 16384, AHEAD = 49152;          // ask for pieces of 16 KB, at most 48 KB before they are written
static bool     on = false, online = false;
static String   version, sum;
static uint32_t size = 0, got = 0, asked = 0, heardAt = 0, restartAt = 0;
static int      told = -1;
static esp_ota_handle_t handle = 0;
static const esp_partition_t* place = nullptr;
static mbedtls_sha256_context sha;

bool active() { return on; }
int  percent() { return size ? (int)((uint64_t)got * 100 / size) : 0; }

static void stop() { if (!on) return; on = false; mbedtls_sha256_free(&sha); voice::listenFor(voice::WAKE_WORD); }

void failed(const String& why) {
  if (!on || restartAt) return;
  esp_ota_abort(handle);
  stop();
  cloud::updateSays(percent(), why);
}

String start(JsonObjectConst a) {
  if (on) return "";                                        // already busy with it
  String v = a["version"] | "", s = a["sha256"] | "";
  uint32_t n = a["size"] | 0;
  if (!v.length() || s.length() != 64 || n < 100000) return "That update is not valid";
  if (v == GAMMA_FW_VERSION) return "This board already has that version";
  if (talk::active()) return "Gamma is in a conversation. Try again when it is finished";
  if (battery::percent() >= 0 && battery::percent() < 20) return "The battery is low. Charge the board first";
  place = esp_ota_get_next_update_partition(nullptr);
  if (!place || n > place->size) return "This board has no room for an update";
  esp_err_t e = esp_ota_begin(place, OTA_WITH_SEQUENTIAL_WRITES, &handle);
  if (e != ESP_OK) return e == ESP_ERR_OTA_ROLLBACK_INVALID_STATE ? "The board is still checking its last update. Try again in a minute" : "The board could not prepare the update";
  mbedtls_sha256_init(&sha); mbedtls_sha256_starts(&sha, 0);
  version = v; sum = s; size = n; got = asked = 0; told = -1; restartAt = 0; heardAt = millis();
  on = true;
  voice::listenFor(voice::NOTHING);
  return "";
}

static void finish() {
  uint8_t d[32]; char hex[65];
  mbedtls_sha256_finish(&sha, d);
  for (int i = 0; i < 32; i++) snprintf(hex + i * 2, 3, "%02x", d[i]);
  if (!sum.equalsIgnoreCase(hex)) return failed("The download was damaged. Nothing was changed, try again");
  if (esp_ota_end(handle) != ESP_OK || esp_ota_set_boot_partition(place) != ESP_OK) { stop(); return cloud::updateSays(percent(), "The new version is not usable. Nothing was changed"); }
  cloud::updateSays(100, "");
  restartAt = millis() + 800;                              // after the last message has left
}

void data(const uint8_t* f, size_t len) {
  if (!on || restartAt || len < 6) return;
  uint32_t at = f[1] | f[2] << 8 | f[3] << 16 | (uint32_t)f[4] << 24;
  f += 5; len -= 5;
  if (at != got || len > size - got) return;               // from before a lost link: it is asked for again
  if (esp_ota_write(handle, f, len) != ESP_OK) return failed("The board could not store the update");
  mbedtls_sha256_update(&sha, f, len);
  got += len; heardAt = millis();
  if (got == size) finish();
}

void linked() {
  online = true; asked = got;                              // whatever was on its way is lost
  esp_ota_img_states_t state;
  if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK && state == ESP_OTA_IMG_PENDING_VERIFY) esp_ota_mark_app_valid_cancel_rollback();
}

void loop() {
  uint32_t now = millis();
  if (restartAt) { if ((int32_t)(now - restartAt) > 0) ESP.restart(); return; }
  if (!online && now > 300000) {                           // five minutes without the server: was it this new version?
    online = true;
    esp_ota_img_states_t state;
    if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK && state == ESP_OTA_IMG_PENDING_VERIFY) esp_ota_mark_app_invalid_rollback_and_reboot();
  }
  if (!on) return;
  if (now - heardAt > 120000) return failed("The download stopped. Check the Wi-Fi and try again");
  if (!cloud::online()) return;
  static uint32_t again = 0;
  if (now - heardAt > 8000 && now - again > 8000) { again = now; asked = got; }
  while (asked < size && asked - got < AHEAD) { uint32_t n = min(ASK, size - asked); cloud::askFirmware(version, asked, n); asked += n; }
  if (percent() / 2 != told) { told = percent() / 2; cloud::updateSays(percent(), ""); }
}
}
