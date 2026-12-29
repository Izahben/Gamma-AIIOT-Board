#pragma once
#include <stdint.h>
// IMA ADPCM, the same as cloud/src/adpcm.js: [1, step index, last sample (int16 LE), then two samples per byte].
namespace adpcm {
struct State { int index = 0; int last = 0; };
int encode(State& s, const int16_t* pcm, int n, uint8_t* out);          // n even; returns the bytes written (4 + n / 2)
int decode(const uint8_t* frame, int len, int16_t* out, int room);      // returns the samples, 0 when it is not a frame
}
