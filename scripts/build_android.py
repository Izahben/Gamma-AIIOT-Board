"""Build a signed development APK from the app/ folder (sign-in, chat, things, configure)."""

import argparse
import os
from pathlib import Path
import subprocess
import tempfile
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
ANDROID = ROOT / "android"
BUILD = ROOT / ".build" / "android"
MIN_SDK = "24"
TARGET_SDK = "35"
TOOLS_VERSION = "35.0.0"
EXECUTABLE = ".exe" if os.name == "nt" else ""


def run(*args):
    subprocess.run([str(item) for item in args], check=True)


def jdk_executable(name):
    java_home = os.getenv("JAVA_HOME")
    return Path(java_home) / "bin" / (name + EXECUTABLE) if java_home else name


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sdk", type=Path, help="Android SDK directory")
    args = parser.parse_args()
    default_sdk = (
        Path(os.getenv("LOCALAPPDATA", Path.home() / "AppData/Local")) / "Android/Sdk"
        if os.name == "nt" else
        Path.home() / ("Library/Android/sdk" if os.uname().sysname == "Darwin" else "Android/Sdk")
    )
    sdk = args.sdk or Path(os.getenv("ANDROID_HOME") or os.getenv("ANDROID_SDK_ROOT") or default_sdk)
    tools = sdk / "build-tools" / TOOLS_VERSION
    platform = sdk / "platforms" / ("android-" + TARGET_SDK) / "android.jar"
    aapt = tools / ("aapt2" + EXECUTABLE)
    zipalign = tools / ("zipalign" + EXECUTABLE)
    d8 = tools / "lib/d8.jar"
    signer = tools / "lib/apksigner.jar"
    if any(not path.is_file() for path in (platform, aapt, zipalign, d8, signer)):
        parser.error(f'Install "platforms;android-{TARGET_SDK}" and "build-tools;{TOOLS_VERSION}" in {sdk}.')

    BUILD.mkdir(parents=True, exist_ok=True)
    keystore = BUILD / "gamma-dev.keystore"
    if not keystore.exists():
        run(jdk_executable("keytool"), "-genkeypair", "-keystore", keystore, "-alias", "gamma-dev",
            "-storepass", "android", "-keypass", "android", "-keyalg", "RSA", "-keysize", 2048,
            "-validity", 10000, "-dname", "CN=Gamma Development")

    java = jdk_executable("java")
    output = BUILD / "Gamma-dev.apk"
    with tempfile.TemporaryDirectory(dir=BUILD) as directory:
        work = Path(directory)
        resources = work / "resources.zip"
        unsigned = work / "unsigned.apk"
        aligned = work / "aligned.apk"
        signed = work / "signed.apk"
        classes = work / "classes"
        classes.mkdir()

        run(aapt, "compile", "--dir", ANDROID / "res", "-o", resources)
        run(aapt, "link", "--manifest", ANDROID / "AndroidManifest.xml", "-I", platform,
            "--min-sdk-version", MIN_SDK, "--target-sdk-version", TARGET_SDK,
            "-A", ROOT / "app", "-o", unsigned, resources)
        run(java, "-m", "jdk.compiler/com.sun.tools.javac.Main", "-source", "8", "-target", "8",
            "-Xlint:-options", "-classpath", platform, "-d", classes,
            *sorted((ANDROID / "src").rglob("*.java")))
        run(java, "-cp", d8, "com.android.tools.r8.D8", "--lib", platform, "--min-api", MIN_SDK,
            "--output", work, *sorted(classes.rglob("*.class")))
        with ZipFile(unsigned, "a") as apk:
            apk.write(work / "classes.dex", "classes.dex")

        run(zipalign, "-f", "4", unsigned, aligned)
        run(java, "-jar", signer, "sign", "--ks", keystore, "--ks-key-alias", "gamma-dev",
            "--ks-pass", "pass:android", "--key-pass", "pass:android",
            "--out", signed, aligned)
        run(java, "-jar", signer, "verify", signed)
        signed.replace(output)

    print(f"Built {output}")


if __name__ == "__main__":
    main()
