#include "adpcm.h"
namespace adpcm {
static const int16_t STEP[89] = {7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337,
  371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493,
  10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767};
static const int8_t MOVE[8] = {-1, -1, -1, -1, 2, 4, 6, 8};
static inline int clamp(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }

static inline int step(State& s, int code) {
  int size = STEP[s.index], d = size >> 3;
  if (code & 4) d += size;
  if (code & 2) d += size >> 1;
  if (code & 1) d += size >> 2;
  s.last  = clamp(code & 8 ? s.last - d : s.last + d, -32768, 32767);
  s.index = clamp(s.index + MOVE[code & 7], 0, 88);
  return s.last;
}

static inline int one(State& s, int x) {
  int diff = x - s.last, code = 0, size = STEP[s.index];
  if (diff < 0) { code = 8; diff = -diff; }
  if (diff >= size) { code |= 4; diff -= size; }
  size >>= 1;
  if (diff >= size) { code |= 2; diff -= size; }
  size >>= 1;
  if (diff >= size) code |= 1;
  step(s, code);
  return code;
}

int encode(State& s, const int16_t* pcm, int n, uint8_t* out) {
  out[0] = 1; out[1] = s.index; out[2] = s.last & 255; out[3] = (s.last >> 8) & 255;
  for (int i = 0; i < n; i += 2) { int low = one(s, pcm[i]); out[4 + i / 2] = low | one(s, pcm[i + 1]) << 4; }
  return 4 + n / 2;
}

int decode(const uint8_t* f, int len, int16_t* out, int room) {
  if (len < 5 || f[0] != 1 || f[1] > 88 || (len - 4) * 2 > room) return 0;
  State s; s.index = f[1]; s.last = (int16_t)(f[2] | f[3] << 8);
  int k = 0;
  for (int i = 4; i < len; i++) { out[k++] = step(s, f[i] & 15); out[k++] = step(s, f[i] >> 4); }
  return k;
}
}
