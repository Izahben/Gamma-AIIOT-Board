#pragma once

#ifndef GAMMA_FW_VERSION       // the update test builds the same code under another number
#define GAMMA_FW_VERSION "gamma-1.6.0"
#endif

// ---- Cloud ----
// Where the board connects. The app can change it over USB when it flashes the board.
#define DEFAULT_HOST    "gamma.aiiotboard.workers.dev"

// ---- Local Wi-Fi (setup, or when there is no internet) ----
// Name: Gamma-XXXX. The password is random for each board and shown on its screen.
#define AP_CHANNEL      6
#define AP_MAX_CLIENTS  4             // address is always http://192.168.4.1

// ---- Board pins until changed in the app (-1 = not used) ----
#define PIN_MIC_SCK   5
#define PIN_MIC_WS    4
#define PIN_MIC_SD    6
#define PIN_AMP_BCLK  15
#define PIN_AMP_LRC   16
#define PIN_AMP_DIN   7
#define PIN_OLED_SDA  41
#define PIN_OLED_SCL  42
#define PIN_BATT_ADC  1

// ---- Devices ----
#define MAX_DEVICES     24

// ---- Servo (LEDC PWM, up to 8 at once on the ESP32-S3) ----
#define MAX_SERVOS          8
#define SERVO_FREQ_HZ       50
#define SERVO_PWM_BITS      14
#define SERVO_MIN_US        500    // pulse width at 0 degrees
#define SERVO_MAX_US        2400   // pulse width at 180 degrees
#define SERVO_DEFAULT_ANGLE 90     // where a servo starts after boot
#define NAME_MAX_LEN    23
#define LED_ACTIVE_LOW  0             // 1 if your LED is wired GPIO -> LED -> 3V3
#define RELAY_ACTIVE_LOW 0            // 1 if your relay module switches ON when its IN pin is LOW

// ---- Board ----
// 1 = module has octal PSRAM (N8R8, N16R8...): GPIO33-37 are reserved.
// 0 = quad/no PSRAM (N4, N8, N16R2...): GPIO33-37 become usable.
#define OCTAL_PSRAM     1
