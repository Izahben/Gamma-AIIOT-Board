"""After a build, copy the flashable files into app/firmware/ with a manifest for the in-app flasher.

The parts are kept separate (not one merged file) so that updating a board does not wipe its saved
Wi-Fi, identity and devices, which live between them.
"""
Import("env")  # noqa: F821
import hashlib, json, os, re, shutil


def release(source, target, env):
    build = env.subst("$BUILD_DIR")
    project = env.subst("$PROJECT_DIR")
    out = os.path.abspath(os.path.join(project, "..", "app", "firmware"))
    os.makedirs(out, exist_ok=True)
    boot_app0 = os.path.join(env.PioPlatform().get_package_dir("framework-arduinoespressif32"), "tools", "partitions", "boot_app0.bin")
    parts = [("bootloader.bin", os.path.join(build, "bootloader.bin"), 0x0), ("partitions.bin", os.path.join(build, "partitions.bin"), 0x8000),
             ("boot_app0.bin", boot_app0, 0xE000), ("gamma.bin", os.path.join(build, "firmware.bin"), 0x10000),
             ("voice.bin", os.path.join(project, "models", "voice.bin"), 0x810000)]
    version = re.search(r'GAMMA_FW_VERSION\s+"([^"]+)"', open(os.path.join(project, "include", "config.h")).read()).group(1)
    manifest = {"name": "Gamma", "version": version, "chip": "ESP32-S3",
                "notes": [l.strip() for l in open(os.path.join(project, "NOTES.txt"), encoding="utf-8") if l.strip()], "parts": []}
    for name, src, offset in parts:
        shutil.copyfile(src, os.path.join(out, name))
        data = open(src, "rb").read()
        manifest["parts"].append({"file": name, "offset": offset, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(), "md5": hashlib.md5(data).hexdigest()})
    with open(os.path.join(out, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
    print("release_files:", out)


env.AddPostAction("$BUILD_DIR/${PROGNAME}.bin", release)  # noqa: F821
