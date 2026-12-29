#pragma once
#include <Arduino.h>
// The MAX98357 amplifier. Its own task plays frames from a large buffer in PSRAM, so a slow network does not stutter.
namespace speaker {
  void     beep(int volume);                               // two short rising notes
  bool     add(const uint8_t* frame, size_t len);          // sound from the server (see adpcm.h)
  void     finish();                                       // no more frames will come for this answer
  void     stop();                                         // throw away what is left
  bool     playing();                                      // from the first frame until the last was heard
  uint32_t added();                                        // frames since the last start, and how many were heard
  uint32_t heard();
  float    loud();                                         // 0-1, for the mouth
  void     setVolume(int percent);
}
