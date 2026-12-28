#include "settings.h"
#include <Preferences.h>
#include "config.h"
#include "device_store.h"

extern DeviceStore devices;
Settings settings;
static Preferences nvs;

String apName() {
  char name[16];
  uint64_t mac = ESP.getEfuseMac();
  snprintf(name, sizeof name, "Gamma-%02X%02X", (uint8_t)(mac >> 32), (uint8_t)(mac >> 40));
  return name;
}

void Settings::begin() {
  static const BoardPin defaults[BOARD_PINS] = {
    {"mic_sck", "microphone", PIN_MIC_SCK}, {"mic_ws", "microphone", PIN_MIC_WS}, {"mic_sd", "microphone", PIN_MIC_SD},
    {"amp_bclk", "speaker", PIN_AMP_BCLK}, {"amp_lrc", "speaker", PIN_AMP_LRC}, {"amp_din", "speaker", PIN_AMP_DIN},
    {"oled_sda", "screen", PIN_OLED_SDA}, {"oled_scl", "screen", PIN_OLED_SCL}, {"batt_adc", "battery sensor", PIN_BATT_ADC},
    {"sensor_sda", "temperature sensor", -1}, {"sensor_scl", "temperature sensor", -1}};
  nvs.begin("gamma-sys", false);
  ssid   = nvs.getString("ssid", "");
  pass   = nvs.getString("pass", "");
  host   = nvs.getString("host", DEFAULT_HOST);
  id     = nvs.getString("id", "");
  secret = nvs.getString("secret", "");
  apPass = nvs.getString("appass", "");
  if (apPass.length() != 8) {
    apPass = "";
    for (int i = 0; i < 8; i++) apPass += char('0' + esp_random() % 10);
    nvs.putString("appass", apPass);
  }
  batteryFitted = nvs.getBool("batfit", true);
  batteryRatio  = nvs.getFloat("batratio", 2.0f);
  for (int i = 0; i < BOARD_PINS; i++) {
    pins[i] = defaults[i];
    pins[i].gpio = nvs.getInt(pins[i].key, defaults[i].gpio);
  }
}

void Settings::saveWifi(const String& s, const String& p) { ssid = s; pass = p; nvs.putString("ssid", s); nvs.putString("pass", p); }
void Settings::forgetWifi() { saveWifi("", ""); }
void Settings::saveHost(const String& h) { host = h; nvs.putString("host", h); }
void Settings::saveIdentity(const String& i, const String& s) { id = i; secret = s; nvs.putString("id", i); nvs.putString("secret", s); }

int Settings::pin(const char* key) const {
  for (auto& p : pins) if (!strcmp(p.key, key)) return p.gpio;
  return -1;
}

const char* Settings::reservedBy(int gpio) const {
  for (auto& p : pins) if (p.gpio == gpio) return p.label;
  return nullptr;
}

void Settings::savePins() { for (auto& p : pins) nvs.putInt(p.key, p.gpio); }

void Settings::setScreen(int sda, int scl) {
  for (auto& p : pins) {
    if (p.gpio == sda || p.gpio == scl) p.gpio = -1;      // the screen really is there, so whatever claimed it was wrong
    if (!strcmp(p.key, "oled_sda")) p.gpio = sda;
    if (!strcmp(p.key, "oled_scl")) p.gpio = scl;
  }
  savePins();
}

String Settings::setPins(JsonObjectConst in, JsonObjectConst hw) {
  BoardPin next[BOARD_PINS];
  for (int i = 0; i < BOARD_PINS; i++) {
    next[i] = pins[i];
    JsonVariantConst v = in[next[i].key];
    if (!in[next[i].key].isUnbound()) next[i].gpio = v.isNull() ? -1 : v.as<int>();
  }
  for (int i = 0; i < BOARD_PINS; i++) {
    int g = next[i].gpio;
    if (g < 0) continue;
    if (const char* why = DeviceStore::pinBlockReason(g)) return "GPIO " + String(g) + " " + why;
    if (devices.uses(g)) return "GPIO " + String(g) + " is already used by one of your devices";
    if (!strcmp(next[i].key, "batt_adc") && (g < 1 || g > 10)) return "The battery pin must be GPIO 1 to 10";
    for (int j = 0; j < i; j++) if (next[j].gpio == g) return "GPIO " + String(g) + " is assigned twice";
  }
  float ratio = hw["batteryRatio"] | batteryRatio;
  if (ratio < 1 || ratio > 10) return "The divider ratio must be 1 to 10";
  for (int i = 0; i < BOARD_PINS; i++) pins[i] = next[i];
  savePins();
  batteryRatio  = ratio;
  batteryFitted = hw["batteryFitted"] | batteryFitted;
  nvs.putFloat("batratio", batteryRatio);
  nvs.putBool("batfit", batteryFitted);
  return "";
}

void Settings::toJson(JsonDocument& doc) const {
  JsonObject p = doc["pins"].to<JsonObject>();
  for (auto& x : pins) if (x.gpio >= 0) p[x.key] = x.gpio; else p[x.key] = nullptr;
  doc["hw"]["batteryFitted"] = batteryFitted;
  doc["hw"]["batteryRatio"]  = batteryRatio;
}
