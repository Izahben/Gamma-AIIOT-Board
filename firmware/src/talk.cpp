#include "talk.h"
#include <deque>
#include "cloud.h"
#include "speaker.h"
#include "voice.h"

namespace talk {
enum Step { OFF, LISTEN, THINK, SPEAK };
static Step     step = OFF;
static uint32_t since = 0, moodAt = 0, noteUntil = 0, wordAt = 0, wordWait = 0, listenHeard = 0;
static face::Mood mood = face::NEUTRAL;
static bool     told = false, saidAll = false;
static String   lines[2];                                   // the words on the screen
static String   answer;                                     // this answer so far, as received
struct Word { uint32_t frame; String text; };
static std::deque<Word> words;                              // still to be shown, each with its place in the sound

static void go(Step s) {
  step = s; since = millis();
  voice::listenFor(s == LISTEN ? voice::SPEECH : s == THINK ? voice::NOTHING : voice::WAKE_WORD);
#ifdef GAMMA_NO_RADIO
  static const char* NAMES[] = {"OFF", "LISTEN", "THINK", "SPEAK"};
  Serial0.printf("TALK %s\n", NAMES[s]);
#endif
}
static void setMood(face::Mood m) { mood = m; moodAt = millis(); }
static void clearWords() { words.clear(); lines[0] = lines[1] = ""; answer = ""; }

// The screen font knows Latin letters only: turn typographic signs into plain ones and leave out the rest.
static String plain(const char* t) {
  String out;
  for (const uint8_t* p = (const uint8_t*)t; *p;) {
    uint32_t c = *p++;
    int more = c >= 0xF0 ? 3 : c >= 0xE0 ? 2 : c >= 0xC0 ? 1 : 0;
    if (more) c &= 0x3F >> more;
    while (more-- && (*p & 0xC0) == 0x80) c = c << 6 | (*p++ & 0x3F);
    if (c == 0x2018 || c == 0x2019) out += '\'';
    else if (c == 0x201C || c == 0x201D) out += '"';
    else if (c == 0x2013 || c == 0x2014) out += '-';
    else if (c == 0x2026) out += "...";
    else if (c == 0x20A6) out += 'N';                       // naira
    else if (c == '\n' || c == '\t') out += ' ';
    else if (c >= 32 && c < 256 && c != 127) out += (char)c;
  }
  return out;
}

static void showWord(String w) {                            // two lines; the older one moves up and out
  w.trim();
  if (!w.length()) return;
  while (w.length() > 21) { showWord(w.substring(0, 21)); w = w.substring(21); }
  if (lines[1].length() && lines[1].length() + 1 + w.length() > 21) { lines[0] = lines[1]; lines[1] = ""; }
  lines[1] += (lines[1].length() ? " " : "") + w;
}
static void showText(const String& t) {
  lines[0] = lines[1] = "";
  for (int a = 0; a < (int)t.length();) { int b = t.indexOf(' ', a); if (b < 0) b = t.length(); showWord(t.substring(a, b)); a = b + 1; }
}
static void note(const String& t, uint32_t ms) { showText(t); noteUntil = millis() + ms; }

static void finish(const char* tell = nullptr) {
  if (tell) cloud::talk(tell);
  speaker::stop();
  words.clear();
  go(OFF);
}

bool active() { return step != OFF; }

void wake() {
  if (step == OFF) {
    if (!cloud::paired()) { setMood(face::CONFUSED); note(cloud::online() ? "Link me in the Gamma app first" : "I am offline right now", 4000); return; }
    voice::beep();
    clearWords(); setMood(face::NEUTRAL); noteUntil = 0; told = false; listenHeard = 0;
    cloud::talk("start");
    go(LISTEN);
  } else if (step == SPEAK) {
    String said = answer, name = voice::name();
    said.toLowerCase(); name.toLowerCase();
    if (said.indexOf(name) >= 0) return;                    // that was the board saying its own name
    speaker::stop();
    cloud::talk("interrupt");
    clearWords(); setMood(face::NEUTRAL);
    go(LISTEN);
  }
}

void message(JsonDocument& m) {
  String t = m["t"] | "";
  if (t == "face") { setMood(face::parse(m["f"] | "")); return; }
  if (step == OFF) return;                                  // too late, that conversation is over
  if (t == "cap") {
    String text = plain(m["text"] | "");
    if (strcmp(m["who"] | "", "you") == 0) { if (step != SPEAK) showText(text); return; }
    if (!answer.length()) words.clear();
    answer += text;
    // Pieces may end in the middle of a word: join them to the last one unless a space comes between.
    for (int a = 0; a < (int)text.length();) {
      int b = text.indexOf(' ', a + 1); if (b < 0) b = text.length();
      String piece = text.substring(a, b);
      if (piece[0] != ' ' && words.size()) words.back().text += piece;
      else words.push_back({speaker::playing() ? speaker::added() : 0, piece});
      a = b;
    }
    return;
  }
  String s = m["s"] | "";
#ifdef GAMMA_NO_RADIO
  Serial0.printf("SERVER %s\n", s.c_str());
#endif
  if (s == "hear") { listenHeard = millis(); noteUntil = 0; if (step == LISTEN) lines[0] = lines[1] = ""; }
  else if (s == "think") { if (step == LISTEN) go(THINK); }
  else if (s == "speak") { lines[0] = lines[1] = ""; wordAt = wordWait = 0; saidAll = told = false; go(SPEAK); }
  else if (s == "said") { saidAll = true; speaker::finish(); if (step != SPEAK) go(SPEAK); }
  else if (s == "again") { note(plain(m["text"] | ""), 6000); voice::beep(); since = millis(); }
  else if (s == "end") {
    String why = m["why"] | "", text = plain(m["text"] | "");
    finish();
    if (why == "sleep") setMood(face::ASLEEP);
    else if (text.length()) { setMood(face::SAD); note(text, 5000); }
    else if (why == "bye") setMood(face::HAPPY);
  }
}

void audio(const uint8_t* f, size_t len) { if (step == SPEAK) speaker::add(f, len); }

void loop() {
  uint32_t now = millis();
  if (step == OFF) return;
  if (!cloud::paired()) { finish(); setMood(face::SAD); note("I lost the connection", 4000); return; }
  if (step == LISTEN) {
    static uint8_t frame[voice::FRAME_BYTES];
    while (voice::nextFrame(frame)) cloud::sound(frame, sizeof frame);
    if (now - since > 40000) finish("stop");                // the server normally ends this much earlier
  } else if (step == THINK) {
    if (now - since > 35000) { finish("stop"); setMood(face::SAD); note("No answer. Try again", 4000); }
  } else {
    bool over = saidAll && !speaker::playing();
    // A word appears when its sound is reached, and not faster than people read.
    while (words.size() && (over || words.front().frame <= speaker::heard() + 2) && (int32_t)(now - wordAt - wordWait) >= 0) {
      wordWait = over ? 40 : words.front().text.length() * 50;
      wordAt = now;
#ifdef GAMMA_NO_RADIO
      Serial0.printf("WORD %lu %s\n", (unsigned long)speaker::heard(), words.front().text.c_str());
#endif
      showWord(words.front().text);
      words.pop_front();
    }
    if (over && !words.size() && !told) {
      told = true;
      cloud::talk("played");
      answer = "";
      go(LISTEN);
      noteUntil = now + 2500;                               // leave the last words a moment longer
    } else if (now - since > 180000) finish("stop");
  }
}

bool scene(face::Scene& s) {
  uint32_t now = millis();
  bool note = (int32_t)(noteUntil - now) > 0;
  // A feeling fades after a while, except sleep.
  if (mood != face::NEUTRAL && mood != face::ASLEEP && step != SPEAK && now - moodAt > 6000) mood = face::NEUTRAL;
  s.mood = mood;
  if (step == OFF) { if (note) { s.line1 = lines[0].c_str(); s.line2 = lines[1].c_str(); } return note || mood != face::NEUTRAL; }
  s.listening = step == LISTEN; s.thinking = step == THINK; s.speaking = step == SPEAK;
  s.loud = step == LISTEN ? voice::loud() : speaker::loud();
  if (step != LISTEN || note) { s.line1 = lines[0].c_str(); s.line2 = lines[1].c_str(); }
  else s.foot = listenHeard > since ? "I hear you..." : "Listening...";
  return true;
}
}
