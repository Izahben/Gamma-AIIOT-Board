"""Preview the face as the OLED shows it.   python3 face_preview.py <u8g2 clib folder's parent> <out.png | out.gif>"""
import subprocess, sys, tempfile
from pathlib import Path
from PIL import Image, ImageDraw
src, out, here = Path(sys.argv[1]), sys.argv[2], Path(__file__).parent
work = Path(tempfile.mkdtemp()); objects = []
subprocess.run(f"cd {work} && gcc -O1 -c {src}/clib/*.c", shell=True, check=True)
subprocess.run(f"g++ -O1 -Wall -I{src} -o {work}/face {here}/face_preview.cpp {here}/../src/face.cpp {work}/*.o -lm", shell=True, check=True)
raw = subprocess.run([f"{work}/face"] + (["film"] if out.endswith("gif") else []), capture_output=True, check=True).stdout
frames = [Image.frombytes("L", (128, 64), raw[i:i + 8192]) for i in range(0, len(raw), 8192)]
if out.endswith("gif"):
    big = [f.resize((384, 192), Image.NEAREST) for f in frames]
    big[0].save(out, save_all=True, append_images=big[1:], duration=66, loop=0)
else:
    names = "neutral happy laughing sad curious surprised angry love sleepy confused wink cool asleep LISTENING THINKING SPEAKING IDLE".split()
    sheet = Image.new("RGB", (4 * 270 + 10, 5 * 160 + 10), (60, 60, 66)); d = ImageDraw.Draw(sheet)
    for i, f in enumerate(frames):
        x, y = 10 + i % 4 * 270, 10 + i // 4 * 160
        sheet.paste(f.resize((256, 128), Image.NEAREST).convert("RGB"), (x, y)); d.text((x + 4, y + 131), names[i], fill=(255, 255, 255))
    sheet.save(out)
print(len(frames), "frames")
