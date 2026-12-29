"""Spoken test clips for cloud/tools/voice-check.mjs: "Gamma" in many voices, and speech that must not wake the board.
Needs: pico2wave (libttspico-utils), flite, espeak-ng, sox.   python3 make_audio.py <out folder> [set number]"""
import json, os, random, struct, subprocess, sys
from pathlib import Path

out = Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
seed = int(sys.argv[2]) if len(sys.argv) > 2 else 1
rnd = random.Random(seed)
WORD = os.getenv("WORD", "Gamma")                          # test another wake word
VOICES = ["pico:en-US", "pico:en-GB", "flite:slt", "flite:rms", "flite:awb", "flite:kal16"] + [
    f"espeak:{v}" for v in ("en-us+m1", "en-gb+f2", "en-gb-scotland+m2", "en-029+m4", "en-gb-x-rp+f4", "en-us+f1", "en-gb+m7")]
OTHER = ["grandma", "camera", "drama", "gamble", "comma", "hammer", "summer", "garment", "come on", "got my", "llama", "mama", "gather", "dharma",
    "turn on the light in the kitchen", "what is the weather like today", "I will call my mother tomorrow morning", "can I have some more coffee",
    "the programmer came home for dinner", "good morning everybody, welcome to the show", "this is my first video about robots",
    "how far is it to the market from here", "we are going to the farm on Monday", "the game is almost over", "please give me the hammer"]


def say(text, voice):
    engine, name = voice.split(":")
    raw = str(out / "say.wav")
    if engine == "pico": subprocess.run(["pico2wave", "-l", name, "-w", raw, text], check=True)
    elif engine == "flite": subprocess.run(["flite", "-voice", name, "-t", text, "-o", raw], check=True)
    else: subprocess.run(["espeak-ng", "-v", name, "-s", "150", "-w", raw, text], check=True)
    change = ["tempo", f"{rnd.uniform(.85, 1.2):.2f}", "pitch", str(rnd.randint(-150, 150)), "gain", "-n", str(-rnd.randint(4, 20))]
    return subprocess.run(["sox", raw, "-t", "raw", "-r", "16000", "-c", "1", "-b", "16", "-e", "signed", "-", *change], check=True, capture_output=True).stdout


TALK = ["I think we should leave before it gets dark", "did you see the match last night", "my brother is coming over for lunch", "put the kettle on please",
    "the traffic in Lagos was terrible this morning", "can you hand me the screwdriver", "she said the exam starts at nine", "we need to buy rice and beans",
    "how much does this one cost", "the generator is making a strange noise", "tell him to come and carry the box", "I am building a robot with my friends",
    "the camera is not working again", "open the window it is hot in here", "what time does the bank close", "my phone battery is almost dead",
    "the teacher gave us so much homework", "let me show you how it works", "happy birthday to you", "I got my results yesterday and I passed",
    "we came home after the rain stopped", "they are singing in the other room", "there is no light in the whole street", "press the button and wait a moment"]
if seed >= 100: plan = [(t, v) for t in TALK for v in rnd.sample(VOICES, 2)]      # ordinary talk only
else: plan = [(WORD, v) for v in VOICES] + [("Hey " + WORD, v) for v in rnd.sample(VOICES, 6)] + [(t, rnd.choice(VOICES)) for t in OTHER]
rnd.shuffle(plan)
sound, clips = bytearray(), []
for text, voice in plan:
    clip = say(text, voice)
    room = rnd.choice([15, 40, 120])                         # how noisy the room is
    clip = b"\0" * 12800 + clip + b"\0" * 12800
    samples = struct.unpack(f"<{len(clip) // 2}h", clip[: len(clip) // 2 * 2])
    start = len(sound) // 2
    sound += struct.pack(f"<{len(samples)}h", *(max(-32768, min(32767, int(s + rnd.gauss(0, room)))) for s in samples))
    clips.append({"text": text, "voice": voice, "from": start / 16, "to": len(sound) / 32, "wake": WORD in text, "noise": room})
while len(sound) >= 0x3E0000 - 4: sound = sound[: int(clips.pop()["from"] * 32)]
assert len(sound) < 0x3E0000 - 4, "too long for the spare flash area"
(out / "audio.raw").write_bytes(struct.pack("<I", len(sound) // 2) + sound)
(out / "clips.json").write_text(json.dumps(clips))
print(f"{len(clips)} clips, {len(sound) / 32000:.0f} s")
