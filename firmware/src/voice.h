#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
// The board's ears and beeps: waits for the wake word on the chip itself. No sound leaves the board.
namespace voice {
  enum Job { WAKE_WORD, SPEECH, NOTHING };                 // what the microphone is used for
  constexpr int FRAME_BYTES = 516;                         // 64 ms of sound, see adpcm.h
  void   listenFor(Job j);
  bool   nextFrame(uint8_t* out);                          // recorded speech for the server
#ifdef GAMMA_NO_RADIO
  void   playTape();                                       // for the automatic test
#endif
  float  loud();                                           // 0-1, how loud it is right now
  void   begin();                                          // also after the pins changed
  bool   heard();                                          // true once each time the wake word was said
  void   beep();
  String name();                                           // the wake word
  bool   changed();                                        // the status is new (for example: no sound from the microphone)
  String set(JsonObjectConst in);                          // {on, sensitivity 1-3, volume 0-100, word, sounds[]}: "" or why not
  void   toJson(JsonDocument& doc);                        // doc["voice"]
}
