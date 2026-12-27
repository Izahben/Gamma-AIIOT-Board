"""MQTT transport and a loopback-only virtual ESP32 for the Gamma preview."""

import argparse
import asyncio
import json
from threading import Event, Lock
from time import monotonic, time_ns
from uuid import UUID, uuid4


HOST = "127.0.0.1"
MQTT_PORT = 18883
LED_GPIO = 10
COMMAND_SECONDS = 2
OFFLINE_SECONDS = 4


class BoardOffline(Exception):
    pass


class CommandUnconfirmed(Exception):
    pass


def now_ms():
    return time_ns() // 1_000_000


def read_message(payload):
    try:
        data = json.loads(payload)
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def mqtt_client(role):
    from paho.mqtt import client as mqtt

    return mqtt.Client(
        mqtt.CallbackAPIVersion.VERSION2,
        client_id=f"gamma-{role}-{uuid4().hex}",
        protocol=mqtt.MQTTv311,
        clean_session=True,
    )


class BoardLink:
    def __init__(self, board_id, port):
        self.board_id = str(UUID(str(board_id)))
        self.topic = f"gamma/boards/{self.board_id}"
        self.port = port
        self.lock = Lock()
        self.command_lock = Lock()
        self.report = None
        self.last_seen = 0
        self.waiting = None
        self.client = mqtt_client("server")
        self.client.on_connect = self.connected
        self.client.on_disconnect = self.disconnected
        self.client.on_message = self.received

    def start(self):
        self.client.connect_async(HOST, self.port, keepalive=10)
        self.client.loop_start()

    def close(self):
        self.client.disconnect()
        self.client.loop_stop()

    def connected(self, client, _userdata, _flags, reason, _properties):
        if not reason.is_failure:
            client.subscribe([(self.topic + "/ack", 1), (self.topic + "/state", 0)])

    def disconnected(self, _client, _userdata, _flags, _reason, _properties):
        with self.lock:
            self.report = None

    def received(self, _client, _userdata, message):
        data = read_message(message.payload)
        if (message.retain or data.get("gpio") != LED_GPIO
                or not isinstance(data.get("session"), str)
                or type(data.get("on")) is not bool
                or type(data.get("seq")) is not int):
            return

        with self.lock:
            if message.topic == self.topic + "/state":
                self.update_report(data)
            elif message.topic == self.topic + "/ack" and self.waiting and self.report:
                command, received = self.waiting
                if (data.get("id") == command["id"]
                        and data["session"] == command["session"] == self.report["session"]
                        and data["on"] == command["on"]):
                    self.update_report(data)
                    received.set()

    def update_report(self, data):
        if (self.report and data["session"] == self.report["session"]
                and data["seq"] < self.report["seq"]):
            return
        self.report = data
        self.last_seen = monotonic()

    def online_report(self):
        if self.report is None or monotonic() - self.last_seen > OFFLINE_SECONDS:
            raise BoardOffline("The MQTT board is offline.")
        return self.report

    def led_state(self):
        with self.lock:
            return self.online_report()["on"]

    def set_led(self, on):
        with self.command_lock:
            received = Event()
            with self.lock:
                report = self.online_report()
                desired = not report["on"] if on is None else on
                command = {
                    "id": uuid4().hex,
                    "session": report["session"],
                    "gpio": LED_GPIO,
                    "on": desired,
                    "expires_ms": now_ms() + COMMAND_SECONDS * 1000,
                }
                self.waiting = (command, received)

            try:
                self.client.publish(self.topic + "/cmd", json.dumps(command), qos=1, retain=False)
                if not received.wait(COMMAND_SECONDS):
                    raise CommandUnconfirmed("Unconfirmed. The board did not report the command result.")
                return desired
            finally:
                with self.lock:
                    self.waiting = None


async def run_virtual_board(board_id, port):
    from amqtt.broker import Broker
    from amqtt.client import MQTTClient

    broker = Broker({
        "listeners": {"default": {"type": "tcp", "bind": f"{HOST}:{port}"}},
        "plugins": {"amqtt.plugins.authentication.AnonymousAuthPlugin": {"allow_anonymous": True}},
    })
    await broker.start()

    topic = f"gamma/boards/{board_id}"
    board = MQTTClient("gamma-virtual-esp32", config={"auto_reconnect": False})
    connected = False
    try:
        await board.connect(f"mqtt://{HOST}:{port}", cleansession=True)
        connected = True
        if await board.subscribe([(topic + "/cmd", 1)]) != [1]:
            raise RuntimeError("The broker did not accept the board subscription.")

        report = {"session": uuid4().hex, "gpio": LED_GPIO, "on": False, "seq": 0}
        replies = {}
        print(f"Virtual board {board_id} is listening on {HOST}:{port}. LED is OFF.", flush=True)

        while True:
            await board.publish(topic + "/state", json.dumps(report).encode(), qos=0, retain=False)
            try:
                message = await board.deliver_message(timeout_duration=1)
            except TimeoutError:
                continue
            if message is None:
                continue

            command = read_message(message.data)
            expires = command.get("expires_ms")
            command_id = command.get("id")
            now = now_ms()
            if (message.retain or not isinstance(command_id, str)
                    or type(expires) is not int or not now < expires <= now + COMMAND_SECONDS * 1000
                    or command.get("session") != report["session"]
                    or command.get("gpio") != LED_GPIO or type(command.get("on")) is not bool):
                continue

            replies = {key: entry for key, entry in replies.items() if entry[0] > now}
            if command_id in replies:
                _, reply = replies[command_id]
            else:
                report["on"] = command["on"]
                report["seq"] += 1
                reply = {**report, "id": command_id}
                replies[command_id] = (expires, reply)
                print(f"GPIO {LED_GPIO} {'ON' if report['on'] else 'OFF'} · {command_id[:8]}", flush=True)
            await board.publish(topic + "/ack", json.dumps(reply).encode(), qos=1, retain=False)
    finally:
        if connected:
            await board.disconnect()
        await broker.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("board_id", type=UUID)
    parser.add_argument("--mqtt-port", type=int, default=MQTT_PORT)
    args = parser.parse_args()
    try:
        asyncio.run(run_virtual_board(args.board_id, args.mqtt_port))
    except KeyboardInterrupt:
        pass