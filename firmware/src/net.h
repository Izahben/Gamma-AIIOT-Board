#pragma once
// Is the board on a network? On a real board that is Wi-Fi. The emulator build (GAMMA_NO_RADIO) has an
// emulated network card instead, so the automatic test can run this same firmware against the live server.
#include <WiFi.h>

namespace net {
#ifdef GAMMA_NO_RADIO
void begin();
bool connected();
#else
inline void begin() {}
inline bool connected() { return WiFi.status() == WL_CONNECTED; }
#endif
}
