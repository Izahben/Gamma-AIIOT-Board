# Gamma-AIIoT-Board

Gamma AI + IoT is a custom embedded system I designed and built from scratch to combine artificial intelligence and IoT in a single, easy-to-use platform.

<img width="600" alt="GAMMA AI" src="https://github.com/user-attachments/assets/4e927772-7d85-4c07-9fe2-76124bc2326c" />

**[Open Gamma](https://gamma.aiiotboard.workers.dev/)** · **[Download the Android app](https://github.com/Izahben/Gamma-AIIOT-Board/releases/latest/download/Gamma.apk)**

## What is Gamma?
Gamma is an AI-powered IoT platform designed to let users interact with connected devices through voice, text, and a web dashboard.

<img src="https://github.com/user-attachments/assets/39d08154-0a0b-4c88-b4ec-112006c5e951" alt="Gamma PCB, 3D render" width="700">

*Gamma PCB design, 3D render. The PCB and enclosure are in production.*


## Hardware

- ESP32-S3
- INMP441 microphone and an amplifier for speech in and out
- OLED display
- GPIO expansion header for external devices
- Volume buttons and other IO interfaces

## Status

- [x] Sign in and control your board from anywhere (website and Android app)
- [x] Flash the firmware from the app over USB, then link the board with the code on its screen
- [x] LEDs, relays, servos, push buttons and switches with rules
- [x] AI chat that controls devices by name, reads the battery and checks the weather
- [x] One chat history for the phone and the board
- [x] Local control page on the board's own Wi-Fi when there is no internet
- [x] Voice page: talk to Gamma from the website or the app
- [x] The board wakes up when you say "Gamma" (recognised on the chip)
- [x] Spoken conversations through the board's microphone and speaker, with an animated face and captions on its screen
- [x] Set up devices by asking ("create an LED on pin 12 called Beta")
- [x] BMP280 or BME280 temperature sensor (I2C), read live by the AI

## Get started

1. Install the app: **[Gamma.apk](https://github.com/Izahben/Gamma-AIIOT-Board/releases/latest/download/Gamma.apk)** (Android 7 or newer), or open [gamma.aiiotboard.workers.dev](https://gamma.aiiotboard.workers.dev/) in Chrome or Edge.
2. Create an account and open **Firmware**. Connect the board with a USB cable and tap **Flash the board**.
3. Enter your Wi-Fi. The board's screen shows a code: type it in to link the board to your account.
4. Add your devices under **Configure**, then try "turn on my light" in **Ask Gamma**.

Running your own copy: [docs/SETUP.md](docs/SETUP.md). How the board talks to the server: [docs/PROTOCOL.md](docs/PROTOCOL.md).

## How it fits together

```
 Android app / website ──► Cloudflare Worker + Durable Object ◄── Gamma board
   (Supabase sign-in)       accounts' boards, chat history, AI      (connects out, so no router setup)
```

```
app/        the app: website and Android share it (HTML, CSS, JavaScript, no framework)
android/    Android wrapper: loads app/ and gives it USB
cloud/      the server (Cloudflare Worker), its tests and a simulated board
firmware/   ESP32-S3 firmware (PlatformIO) and the board's local page
app-tools/  builds the USB flasher library used by the app
reference/  earlier MQTT experiment, kept for reference
docs/       setup guide, protocol, images
```

Built with PlatformIO, ESPAsyncWebServer, AsyncTCP, [esptool-js](https://github.com/espressif/esptool-js) (Apache 2.0) and [usb-serial-for-android](https://github.com/mik3y/usb-serial-for-android) (MIT). The dashboard fonts are Syne and JetBrains Mono, under the SIL Open Font License. The wake word uses Espressif's [esp-sr](https://github.com/espressif/esp-sr) MultiNet model (`firmware/models/`, ESPRESSIF MIT License).
