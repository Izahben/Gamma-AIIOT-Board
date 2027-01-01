# Board ↔ backend protocol

The board only ever makes **outbound** connections, so it works behind any home router.
Replace `HOST` with your backend, for example `gamma.example.workers.dev`. Use `https`/`wss` in real use.

## 1. First boot: get an identity

Open `wss://HOST/v1/board/ws` and send `{"t":"register","fw":"…"}`. The answer is
`{"t":"registered","id":"<uuid>","secret":"<random>"}`. Save both in NVS (the server keeps only a hash of the
secret), close, and connect again as below.

## 2. Connect

Open `wss://HOST/v1/board/ws` with the header `X-Gamma-Board: <id>`. Send within 10 seconds:

```
→ {"t":"hello","id":"…","secret":"…","fw":"gamma-1.2.0","state":{…full state…}}
← {"t":"welcome","paired":false,"name":"Gamma","time":1767000000000}
```

Close code 4004 means the identity was refused. `{"t":"unknown_board"}` means the server forgot it (not linked
for 30 days): register again. Send the text `ping` every 25 s (answer: `pong`); after 75 s of silence the server
treats the board as offline. When not linked, send `{"t":"code"}` and show the code: single use, 10 minutes.

### Board → server

| message | meaning |
|---|---|
| `{"t":"state", …state…}` | send after any local change (a button press, a reboot) |
| `{"t":"res","id":N,"ok":true,"data":…}` | answer to a command (`ok:false` + `"error":"why"` to refuse) |
| `{"t":"code"}` | ask for a pairing code (replies `{"t":"code","code","expiresIn"}`, or `{"t":"paired"}`) |
| `{"t":"say","rid":N,"text":"…"}` | the user spoke to the board; the AI answer comes back as `reply` |
| `{"t":"event","name":"button","text":"Door was pressed"}` | shown in the owner's apps |

### Server → board

| message | meaning |
|---|---|
| `{"t":"cmd","id":N,"op":"…","args":{…},"expires":ms}` | do something and answer with `res` within 4 s. **Ignore it if `expires` has passed** (work out the clock offset from `welcome.time`) |
| `{"t":"reply","rid":N,"ok":true,"text":"…"}` | AI answer for a `say` (or `ok:false,"error"`) |
| `{"t":"paired"}` / `{"t":"unpaired"}` | owner linked / unlinked the board. On `unpaired`, request a new code |

### Commands (`op`)

| op | args | answer `data` |
|---|---|---|
| `state` | – | full state |
| `upsert` | `{gpio,name,type,action?,target?}` type is `led`, `relay`, `servo`, `button` or `switch`; for the last two `action` is `none`, `toggle`, `on`, `off` or `follow`, and `target` the GPIO it controls | full state |
| `remove` | `{gpio}` | full state |
| `toggle` | `{gpio}` or `{gpio,state:0|1}` | full state |
| `servo` | `{gpio,angle}` 0–180 | `{gpio,angle}` |
| `pins` | `{pins:{key:gpio|null,…},hw?:{batteryFitted,batteryRatio}}` | full state |
| `climate` | `{name,sda,scl}`: BMP280/BME280; `null` pins = the screen's wires. Refuse when no sensor answers | full state |
| `climate_off` | – | full state |
| `update` | `{version,size,sha256}` | starts a firmware update: the board then sends `{t:'fw',version,at,n}` and gets binary pieces `[2, offset u32 LE, bytes]`, and reports `{t:'update',percent,error?}` |
| `sensors` | – | `{battery:{…},climate:…}` measured now, see below |

The board must **validate everything itself** (pin exists on the S3, is not flash/PSRAM/USB/console, is not
already used) and answer `ok:false` with a plain-English reason, which the app shows.

### State

```json
{ "info": {"fw":"gamma-1.2.0","chip":"ESP32-S3","flashMB":16,"ssid":"Home","ip":"192.168.1.20","heap":200000,"uptime":42},
  "devices": [{"gpio":12,"name":"Beta","type":"led","on":false}, {"gpio":13,"name":"Arm","type":"servo","on":false,"angle":90}],
  "blocked": {"26":"is used by the flash chip"},
  "pins": {"mic_sck":5,"mic_ws":4,"mic_sd":6,"amp_bclk":15,"amp_lrc":16,"amp_din":7,"oled_sda":41,"oled_scl":42,"batt_adc":1},
  "hw": {"batteryFitted":true,"batteryRatio":2},
  "battery": {"status":"ok","volts":3.92,"percent":66},      // null without a divider; status as in cloud/src/battery.js
  "climate": {"name":"Room","ok":true,"chip":"BME280","tempC":28.4,"humidity":61,"pressure":1008.2} }
```

### Battery readings (`sensors`)

The AI decides what the number means, so send raw facts:

```json
{"battery":{"fitted":true,"ratio":2,
            "samplesMv":[1960,1962,1958,1961,1959,1960,1963,1957],
            "probe":{"upMv":2610,"downMv":880}}}
```

* `samplesMv`: 8 or more calibrated ADC readings (`analogReadMilliVolts`) a few ms apart, on an ADC1 pin.
* `ratio`: divider ratio (two equal resistors = 2). The server computes cell voltage = mean × ratio.
* `probe` (optional): the pin's reading with the internal pull-up on, then pull-down on, then restore to plain input.
  An unconnected pin follows the pulls (a swing over 3 V) and is reported as "floating" instead of a made-up percentage.
* `fitted:false` when the user said no divider is wired.

## 3. Setup over USB

115200 baud, one JSON command per line. Answers are lines that start with `@{`; ignore all others.

| command | answer |
|---|---|
| `{"cmd":"info"}` | `{gamma:1,fw,host,ssid,wifi,online,paired,code,screen}` |
| `{"cmd":"networks"}` | `{networks:[{ssid,rssi,open}]}` |
| `{"cmd":"wifi","ssid":"…","pass":"…","host":"…"}` | `{ok:true}` or `{error}`; `host` is optional |
| `{"cmd":"findscreen"}` | `{ok,sda,scl}`: looks for the screen on the free pins and saves where it is |

## 4. App side

Every request carries `Authorization: Bearer <Supabase access token>`; all routes are in `cloud/src/hub-object.js`.
Live updates: `wss://HOST/v1/ws`, first message `{"t":"auth","token":"…"}`.

### Voice

`voice` command: `{"on":true,"sensitivity":2,"volume":60,"word":"Jarvis","sounds":["qnRVgS"],"sure":0.06}` (all optional; `sounds` and `sure`
come with `word`). The state then holds `"voice":{"on":true,"word":"Jarvis","sensitivity":2,"volume":60,"status":"listening","level":40,"wakes":3}`.
The board sends the event `wake` when it hears the word. Sound never leaves the board for this.

### Spoken conversation

After the wake word the board sends `{"t":"talk","act":"start"}` and then its microphone as binary messages: IMA ADPCM, 16 kHz mono,
1024 samples each (`cloud/src/adpcm.js`, `firmware/src/adpcm.cpp`). The server streams them to Qwen and sends back:

| Message | Meaning |
|---|---|
| `{"t":"talk","s":"hear"}` / `"think"` / `"speak"` / `"said"` | somebody speaks / the sentence ended / the answer starts / all of it was sent |
| `{"t":"cap","who":"you","text":"..."}`, `"who":"gamma"` | words for the screen; Gamma's arrive in pieces between the sound they belong to |
| `{"t":"face","f":"happy"}` | expression: see `cloud/src/mood.js` |
| binary | the answer's voice, same format |
| `{"t":"talk","s":"again","text":"..."}` | nothing was heard, listening once more |
| `{"t":"talk","s":"end","why":"sleep"}` | the conversation is over: `sleep`, `bye`, `quiet`, `long` or `error` with a `text` |

The board answers `played` when its speaker is done (it then listens for a follow-up), `interrupt` when the wake word is said while it
speaks, or `stop`. Sound is never stored.
