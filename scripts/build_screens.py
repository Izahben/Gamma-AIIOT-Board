"""Pack app/ as a signed update for installed apps: Gamma-screens.zip, its signature, and a small description.

The signature is made with the APK's signing key; the app checks it against its own certificate.
"""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
MIN_NATIVE = 1                                 # NATIVE_LEVEL in Updates.java that these screens need
LEAVE_OUT = ("firmware/", "screens.json")   # firmware comes from the server
# The names Updates.java accepts. Installed apps refuse the whole download if it holds anything else.
FILE_NAME = re.compile(r"[a-z0-9_-]+\.(html|js|css|json)|vendor/[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*|fonts/[a-z0-9-]+\.woff2")


def description(build):
    return {"build": build, "minNative": MIN_NATIVE}


def main():
    from build_android import PUBLISHED, signing_key
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, default=ROOT / "app")
    parser.add_argument("--out", type=Path, default=ROOT / ".build" / "screens")
    parser.add_argument("--build", type=int, default=int(os.getenv("GAMMA_BUILD") or 0))
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    archive = args.out / "Gamma-screens.zip"
    with ZipFile(archive, "w", ZIP_DEFLATED) as out:
        for path in sorted(p for p in args.app.rglob("*") if p.is_file()):
            name = path.relative_to(args.app).as_posix()
            if name.split("/")[0] not in PUBLISHED and not name.startswith(LEAVE_OUT):
                if not FILE_NAME.fullmatch(name):
                    raise SystemExit(f"{name}: installed apps would refuse this file; add it to PUBLISHED if only the website needs it")
                out.writestr(ZipInfo(name), path.read_bytes(), ZIP_DEFLATED)
        out.writestr(ZipInfo("screens.json"), json.dumps(description(args.build)), ZIP_DEFLATED)

    keystore, password, _alias = signing_key()
    subprocess.run(["openssl", "dgst", "-sha256", "-sign", str(keystore), "-keyform", "P12", "-passin", "env:GAMMA_KS_PASS",
                    "-out", str(archive) + ".sig", str(archive)], check=True, env={**os.environ, "GAMMA_KS_PASS": password})
    manifest = (ROOT / "android" / "AndroidManifest.xml").read_text(encoding="utf-8")
    info = {**description(args.build), "versionCode": int(re.search(r'versionCode="(\d+)"', manifest).group(1)),
            "versionName": re.search(r'versionName="([^"]+)"', manifest).group(1)}
    (args.out / "Gamma-screens.json").write_text(json.dumps(info))
    print(f"Built {archive} ({archive.stat().st_size // 1024} KB), build {args.build}")


if __name__ == "__main__":
    main()
