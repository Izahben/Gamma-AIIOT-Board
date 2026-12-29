"""Turns the stored recording into the file voice-check.mjs needs.   python3 unpack_clips.py <out folder>   (needs sox)"""
import shutil, struct, subprocess, sys
from pathlib import Path
here, out = Path(__file__).parent / "clips", Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
raw = subprocess.run(["sox", str(here / "audio.flac"), "-t", "raw", "-e", "signed", "-b", "16", "-"], check=True, capture_output=True).stdout
(out / "audio.raw").write_bytes(struct.pack("<I", len(raw) // 2) + raw)
shutil.copy(here / "clips.json", out)
