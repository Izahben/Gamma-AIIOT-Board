# Board ↔ backend protocol

The board only ever makes **outbound** connections, so it works behind any home router.
Replace `HOST` with your backend, for example `gamma.example.com`. Use `https`/`wss` in real use.

## 1. First boot: register

```
POST https://HOST/v1/board/register
Content-Type: application/json
{"fw":"gamma-0.2"}

200 {"id":"<uuid>","secret":"<random>","code":"A1B2-C3D4-E5F6-0718","expiresIn":600}
```

* Save `id` and `secret` in NVS. The secret is shown **once**; the server stores only a hash.
* Show `code` on the OLED. It works once, for 10 minutes. 429 means too many registrations from this address.
* After it expires, or if the board is not yet linked, ask for a new one over the socket (`{"t":"code"}`)
  or `POST /v1/board/code {"id","secret"}` (409 if the board is already linked).

## 2. Stay connected

Open `wss://HOST/v1/board/ws`. The first message must arrive within 5 seconds:

```
→ {"t":"hello","id":"…","secret":"…","fw":"gamma-0.2","state":{…full state…}}
← {"t":"welcome","paired":false,"time":1767000000000}
```

A wrong id or secret closes the socket with code 4004. The server pings every 20 s and drops a board that
does not answer, so enable the WebSocket library's heartbeat/pong handling. Reconnect with a delay that grows
up to about 15 s.

### Board → server

| message | meaning |
|---|---|
| `{"t":"state", …state…}` | send after any local change (a button press, a reboot) |
| `{"t":"res","id":N,"ok":true,"data":…}` | answer to a command (`ok:false` + `"error":"why"` to refuse) |
| `{"t":"code"}` | ask for a pairing code (replies `{"t":"code","code","expiresIn"}`, or `{"t":"paired"}`) |
| `{"t":"say","rid":N,"text":"…"}` | the user spoke to the board; the AI answer comes back as `reply` |
| `{"t":"event","name":"button","data":{…}}` | forwarded to the owner's apps |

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
| `upsert` | `{gpio,name,type}` type is `led`, `relay` or `servo` | full state |
| `remove` | `{gpio}` | full state |
| `toggle` | `{gpio}` or `{gpio,state:0|1}` | full state |
| `servo` | `{gpio,angle}` 0–180 | `{gpio,angle}` |
| `pins` | `{pins:{key:gpio|null,…},hw?:{batteryFitted,batteryRatio}}` | full state |
| `sensors` | – | `{battery:{…}}` below |

The board must **validate everything itself** (pin exists on the S3, is not flash/PSRAM/USB/console, is not
already used) and answer `ok:false` with a plain-English reason, which the app shows.

### State

```json
{ "info": {"fw":"gamma-0.2","chip":"ESP32-S3","flashMB":16,"ssid":"Home","ip":"192.168.1.20","heap":200000,"uptime":42},
  "devices": [{"gpio":12,"name":"Beta","type":"led","on":false}, {"gpio":13,"name":"Arm","type":"servo","on":false,"angle":90}],
  "blocked": {"26":"is used by the flash chip"},
  "pins": {"mic_sck":4,"mic_ws":5,"mic_sd":6,"amp_bclk":7,"amp_lrc":8,"amp_din":9,"oled_sda":10,"oled_scl":11,"batt_adc":1},
  "hw": {"batteryFitted":true,"batteryRatio":2} }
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

## 3. Phone side (for reference)

`Authorization: Bearer <Supabase access token>` on every request; see `backend/src/app.js` for all routes.
Live updates: `wss://HOST/v1/ws`, first message `{"t":"auth","token":"…"}`.
