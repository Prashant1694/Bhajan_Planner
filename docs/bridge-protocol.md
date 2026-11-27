# Local audio bridge protocol

The bridge (`scripts/local_asio_bridge.py`) runs on the studio laptop. It opens the USB interface
(WASAPI exclusive, ASIO or WinMM), routes two physical inputs to **CH1 (Vocals)** and **CH2 (Instruments)**,
and serves them to the studio page over a local WebSocket. Nothing leaves the laptop.

```
python scripts/local_asio_bridge.py            # serve ws://127.0.0.1:17940
python scripts/local_asio_bridge.py --list     # print detected devices as JSON and exit
  --device <name or id>   --allow-onboard   --include-loopback   --port 17940   --rate 48000   --blocksize 512
```

Code layout: `scripts/bp_bridge/` holds the pure, unit-tested parts (`protocol.py` wire format and version,
`routing.py` pin routing and level telemetry, `telemetry.py` capture-rate meter). Capture backends and the
server stay in `local_asio_bridge.py` (ASIO workers re-launch that file by path). The studio side is
`public/js/live-stream-bridge-protocol.js`.

## Versioning

| `protocolVersion` | Meaning |
|---|---|
| missing (`"protocol": "BPAS-v1"` only) | Bridge from before versioning. Audio and routing work; no capture stats. |
| 2 | Version + capabilities in the hello, capture stats in `input-levels` and `pong`. |

- Additive fields don't change the version. Bump `PROTOCOL_VERSION` (Python) and `BRIDGE_PROTOCOL_VERSION`
  (JS) together when the contract changes in a way the other side must know about; a test fails if they
  differ.
- The studio warns once per bridge version: an older bridge asks you to update the script (git pull and
  restart it), a newer one asks you to reload the page.

## Connections

| URL | Role |
|---|---|
| `ws://127.0.0.1:17940` | Capture client: receives BPAS audio packets (the live console's input). |
| `ws://127.0.0.1:17940/?mode=monitor` | Monitor: device info and levels only (used to detect the bridge and show pin meters). |

## Bridge -> studio (text frames, JSON)

**`bridge-info`** (hello, sent on connect and after any device / routing change):
`protocol`, `protocolVersion`, `bridgeVersion`, `capabilities[]`, `standby`, `deviceId`, `deviceName`,
`cleanName`, `hostApi`, `isAsio`, `isExclusive`, `sampleRate`, `channels`, `inputChannels[]` (channel
catalog), `routing {ch1, ch2}`, `devices[]`, `registeredAsioDrivers[]`, `blocksize`, `warning`.

**`input-levels`** (10 per second): per-pin `peaksDb[]`, `rmsDb[]`, `noiseFloorsDb[]`, `snrDb[]`,
`activePins[]`, `corr01` (CH1/CH2 correlation), `duplicatedMono`, `routing`, and `stats`:

| `stats` field | Meaning |
|---|---|
| `xruns` | Capture overruns reported by the driver. |
| `droppedFrames`, `droppedBlocks` | Audio the bridge could not hand to the server (send queue full). |
| `framesCaptured` | Frames delivered since start (monotonic). |
| `queueDepth` | Packets waiting to be sent (persistently > 0 means the studio isn't keeping up). |
| `measuredRateHz`, `clockDriftPpmVsPc` | Interface sample rate measured against the PC clock (least-squares over 2 min). |
| `disconnected`, `warning` | Device loss / last capture error. |

**`pong`** (reply to `ping`): the same fields as `stats`. **`asio-panel-status`**: `{opened, message}`.

## Studio -> bridge (text frames, JSON)

| `type` | Fields |
|---|---|
| `ping` | |
| `set-client-mode` | `mode: "monitor"` (anything else = capture client) |
| `set-multichannel-tap` | `enabled` (send BPMC per-pin audio) |
| `set-routing` | `ch1`, `ch2`: pin index (`"0"`), `"stereo"`, `"stereo:a:b"`, or `"none"` |
| `select-device` | `deviceId` |
| `refresh-devices` | |
| `open-asio-panel` | |

Unknown commands are rejected by the studio's `bridgeCommand()` before sending.

## Binary frames (little-endian float32)

```
BPAS  "BPAS" | u32 frames | f32[frames] CH1 | f32[frames] CH2      (CH2 absent for mono devices)
BPMC  "BPMC" | u16 channels | u16 frames | f32[frames] x channels   (planar, one block per physical pin)
```

The studio validates lengths (`parseBridgePacket`); truncated packets are dropped, never read past the end.

## In the browser: ingest

BPAS audio feeds the `bp-asio-ingest` AudioWorklet. The interface clock and the browser's audio clock are
never identical, and WebSocket delivery is bursty, so the ingest runs a jitter buffer with drift
compensation (`LiveStreamDsp.createDriftCompensator`):

- Playback starts once the buffer reaches its target (3072 frames, 64 ms at 48 kHz).
- A PI loop on the smoothed fill level adjusts a resampling ratio (limited to +/-1000 ppm, under 2 cents);
  64-tap Kaiser windowed-sinc interpolation keeps the error below -100 dB up to 20 kHz and is exact at
  whole-sample positions.
- If delivery stalls longer than the buffer, the stall is counted and the buffer re-primes 50 % deeper
  (up to 250 ms) instead of inserting silence again and again.

Raw stems are recorded after the ingest, so this protects them as well. The worklet reports
`asio-telemetry` about every 200 ms: `bufferedFrames`, `targetFrames`, `driftPpm` (interface vs. browser
clock), `underruns`, `overflows`, `primed`. The studio adds stalls to the dropout counter and publishes
`ingest`, `bridge` and `bridgeStats` on `LiveStudioBridge.store`.
