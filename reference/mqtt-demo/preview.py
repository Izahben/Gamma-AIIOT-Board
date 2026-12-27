"""Run the Gamma dashboard with Supabase accounts and simulated boards."""

import argparse
from http.client import HTTPException, HTTPSConnection
from http.server import HTTPServer, SimpleHTTPRequestHandler
import json
from pathlib import Path
import re
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import UUID

from mqtt_link import BoardLink, BoardOffline, CommandUnconfirmed, LED_GPIO, MQTT_PORT


WEB = Path(__file__).resolve().parents[1] / "web"
BOARDS = {}
BLOCKED = {
    **dict.fromkeys(range(22, 26), "does not exist on the ESP32-S3"),
    **dict.fromkeys(range(26, 33), "is used by the flash chip"),
    **dict.fromkeys(range(33, 38), "is used by the octal PSRAM"),
    **dict.fromkeys((19, 20), "is used by USB"),
    **dict.fromkeys((43, 44), "is used by UART0"),
}


class PreviewHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WEB, **kwargs)

    def json(self, status, value):
        data = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def authorized_board(self):
        """Check ownership through Supabase RLS before accessing a board."""
        scheme, _, token = self.headers.get("Authorization", "").partition(" ")
        if scheme.lower() != "bearer" or not token:
            self.json(401, {"error": "Sign in to Gamma first."})
            return None

        try:
            board_id = str(UUID(self.headers.get("X-Gamma-Board", "")))
        except ValueError:
            self.json(400, {"error": "Choose a board from My boards."})
            return None

        host, key = self.server.supabase
        if not key.startswith("sb_publishable_"):
            self.json(503, {"error": "Set the publishable key in web/gamma-config.json and restart."})
            return None

        query = urlencode({"select": "id", "id": f"eq.{board_id}", "is_demo": "eq.true", "limit": 1})
        connection = HTTPSConnection(host, timeout=4)
        try:
            connection.request("GET", "/rest/v1/gamma_boards?" + query, headers={
                "Authorization": "Bearer " + token,
                "apikey": key,
                "Accept": "application/json",
            })
            response = connection.getresponse()
            status, data = response.status, json.loads(response.read(32768))
        except (HTTPException, OSError, ValueError):
            self.json(503, {"error": "Could not verify board access. Try again."})
            return None
        finally:
            connection.close()

        if status == 200 and data == [{"id": board_id}]:
            return board_id
        if status == 401:
            self.json(401, {"error": "Your sign-in session has expired. Sign in again."})
        elif status in (200, 403):
            self.json(403, {"error": "This demo board is unavailable to your account."})
        else:
            self.json(503, {"error": "Could not verify board access. Check your Supabase setup."})
        return None

    def state(self, devices, *, ssid="Preview"):
        self.json(200, {
            "info": {
                "preview": True, "fw": "gamma-preview", "chip": "ESP32-S3 (simulated)",
                "ssid": ssid, "ip": "127.0.0.1", "flashMB": 16,
            },
            "devices": list(devices.values()),
            "blocked": BLOCKED,
        })

    def mqtt_board(self, board_id):
        bridge = getattr(self.server, "mqtt_bridge", None)
        return bridge if bridge and bridge.board_id == board_id else None

    def mqtt_state(self, bridge, form=None):
        try:
            if form is None:
                on = bridge.led_state()
            else:
                state = form.get("state", [None])[0]
                if state not in (None, "0", "1"):
                    return self.json(400, {"error": "Choose ON or OFF."})
                on = bridge.set_led(None if state is None else state == "1")
        except BoardOffline as error:
            return self.json(503, {"error": str(error)})
        except CommandUnconfirmed as error:
            return self.json(504, {"error": str(error)})

        led = {"gpio": LED_GPIO, "name": "Desk LED", "type": "led", "on": on}
        self.state({LED_GPIO: led}, ssid="MQTT Demo")

    def do_GET(self):
        if self.path == "/api/state":
            board_id = self.authorized_board()
            if board_id is None:
                return
            bridge = self.mqtt_board(board_id)
            if bridge:
                return self.mqtt_state(bridge)
            self.state(BOARDS.setdefault(board_id, {}))
        elif self.path == "/sign-in.html":
            self.send_response(302)
            self.send_header("Location", "/")
            self.end_headers()
        else:
            super().do_GET()

    def do_POST(self):
        route = self.path
        if route not in ("/api/devices", "/api/remove", "/api/toggle", "/api/servo"):
            return self.json(404, {"error": "Unknown route"})
        board_id = self.authorized_board()
        if board_id is None:
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 1024:
                raise ValueError
            form = parse_qs(self.rfile.read(size).decode(), max_num_fields=8)
            gpio = int(form["gpio"][0])
            if not 0 <= gpio <= 48 or gpio in BLOCKED:
                raise ValueError
        except (ValueError, KeyError):
            return self.json(400, {"error": "Invalid GPIO or request"})

        bridge = self.mqtt_board(board_id)
        if bridge:
            if route != "/api/toggle" or gpio != LED_GPIO:
                return self.json(400, {"error": "The MQTT demo uses a fixed LED on GPIO 10."})
            return self.mqtt_state(bridge, form)

        devices = BOARDS.setdefault(board_id, {})
        device = devices.get(gpio)
        if route == "/api/devices":
            name = form.get("name", [""])[0].strip()
            kind = form.get("type", ["led"])[0]
            if not re.fullmatch(r"[A-Za-z0-9 _-]{1,23}", name) or kind not in ("led", "relay", "servo"):
                return self.json(400, {"error": "Choose a valid device name and type"})
            if any(item["gpio"] != gpio and item["name"].lower() == name.lower() for item in devices.values()):
                return self.json(400, {"error": f"{name} is already in use"})
            if not device and len(devices) >= 24:
                return self.json(400, {"error": "Device limit reached"})
            if device and device["type"] == kind:
                device["name"] = name
            else:
                if kind == "servo" and sum(item["type"] == "servo" for item in devices.values()) >= 8:
                    return self.json(400, {"error": "Servo limit reached"})
                device = devices[gpio] = {"gpio": gpio, "name": name, "type": kind, "on": False}
                if kind == "servo":
                    device["angle"] = 90
        elif not device:
            return self.json(404, {"error": f"GPIO {gpio} has no device"})
        elif route == "/api/remove":
            del devices[gpio]
        elif route == "/api/toggle":
            if device["type"] == "servo":
                return self.json(400, {"error": "Set an angle for this servo"})
            device["on"] = form["state"][0] == "1" if "state" in form else not device["on"]
        elif route == "/api/servo":
            try:
                angle = int(form["angle"][0])
                if device["type"] != "servo" or not 0 <= angle <= 180:
                    raise ValueError
            except (ValueError, KeyError):
                return self.json(400, {"error": "Choose a servo and an angle from 0 to 180"})
            device["angle"] = angle
            return self.json(200, {"gpio": gpio, "angle": angle})
        self.state(devices)


def load_supabase_config():
    config = json.loads((WEB / "gamma-config.json").read_text(encoding="utf-8"))
    url = urlsplit(config["projectUrl"])
    if (url.scheme != "https" or url.netloc != url.hostname
            or not (url.hostname or "").endswith(".supabase.co")
            or url.path not in ("", "/") or url.query or url.fragment):
        raise ValueError("Use your HTTPS Supabase project URL from Connect.")
    key = config["publishableKey"].strip()
    if key != "PASTE_PUBLISHABLE_KEY_HERE" and not key.startswith("sb_publishable_"):
        raise ValueError("Use a Supabase key that begins with sb_publishable_.")
    return url.hostname, key


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--mqtt-board", type=UUID, help="Board ID of the paired demo that uses MQTT")
    parser.add_argument("--mqtt-port", type=int, default=MQTT_PORT)
    options = parser.parse_args()
    try:
        supabase = load_supabase_config()
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        parser.error(f"Check web/gamma-config.json: {error}")
    with HTTPServer(("127.0.0.1", options.port), PreviewHandler) as server:
        server.supabase = supabase
        try:
            bridge = BoardLink(options.mqtt_board, options.mqtt_port) if options.mqtt_board else None
        except ImportError:
            parser.error("Install paho-mqtt before using --mqtt-board.")
        server.mqtt_bridge = bridge
        if bridge:
            bridge.start()
        print(f"Gamma preview: http://127.0.0.1:{server.server_port} (sign in to open your boards)", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            if bridge:
                bridge.close()