# Local audio bridge protocol

The bridge (`scripts/local_asio_bridge.py`) runs on the studio laptop. It opens the USB interface
(WASAPI exclusive, ASIO or WinMM), routes two physical inputs to **CH1 (Vocals)** and **CH2 (Instruments)**,
serves them to the studio page over a local WebSocket, records the two stems **bit-exact** straight from the
interface, and keeps every session in a visible folder on the laptop's SSD. Nothing leaves the laptop.

```
python scripts/local_asio_bridge.py            # serve ws://127.0.0.1:17940
python scripts/local_asio_bridge.py --list     # print detected devices as JSON and exit
  --device <name or id>   --allow-onboard   --include-loopback   --port 17940   --rate 48000   --blocksize 512
  --recordings-dir <folder>   where sessions go (default: E:\BhajanPlanner, else <home>/Music/BhajanPlanner; never OneDrive)
  --allow-origin <site>       studio site allowed without the laptop prompt (repeatable; also BP_BRIDGE_ALLOWED_ORIGINS)
  --no-origin-prompt          refuse unknown sites instead of asking
  --test-source               add "Bridge Test Source": an exact 2-channel test signal, to test without hardware
```

Code layout: `scripts/bp_bridge/` holds the pure, unit-tested parts (`protocol.py` wire format and version,
`routing.py` pin routing and level telemetry, `telemetry.py` capture-rate meter, `storage.py` recordings
folder + crash-safe WAV writer + stem recorder, `origin.py` which pages may connect). Capture backends and
the server stay in `local_asio_bridge.py` (ASIO workers re-launch that file by path). The studio side is
`public/js/live-stream-bridge-protocol.js` and `public/js/live-stream-bridge-storage.js`.

## Versioning

| `protocolVersion` | Meaning |
|---|---|
| missing (`"protocol": "BPAS-v1"` only) | Bridge from before versioning. Audio and routing work; no capture stats. |
| 2 | Version + capabilities in the hello, capture stats in `input-levels` and `pong`. |
| 3 | Bit-exact stem recording in the bridge and the recordings-folder storage channel (`?mode=storage`); `storage` and `recording` in the hello, `recording` in the capture stats; origin check. |

- Additive fields and capabilities don't change the version (`vst3`, `hash`, `capture-on-demand` and `shutdown` were added to the capabilities that way). Bump `PROTOCOL_VERSION` (Python) and `BRIDGE_PROTOCOL_VERSION`
  (JS) together when the contract changes in a way the other side must know about; a test fails if they
  differ.
- The studio warns once per bridge version: an older bridge asks you to update the script (git pull and
  restart it), a newer one asks you to reload the page.

## Connections

| URL | Role |
|---|---|
| `ws://127.0.0.1:17940` | Capture client: receives BPAS audio packets (the live console's input). |
| `ws://127.0.0.1:17940/?mode=monitor` | Monitor: device info and levels only (used to detect the bridge and show pin meters). |
| `ws://127.0.0.1:17940/?mode=storage` | Storage (protocol 3): the recordings folder and stem recording, see [Storage](#storage-and-bit-exact-stems-protocol-3). |

Pages from this laptop (`localhost`, `127.0.0.1`) may connect. Any other site (the deployed studio) needs one
"Allow" in a dialog on the laptop, remembered in `%APPDATA%\BhajanPlanner\bridge-config.json`; other sites get
HTTP 403. The bridge hears the interface and can read the recordings, so a random web page must not reach it.
The dialog cannot be used against the bridge: allowed sites are decided at once, the dialog has a thread of
its own (recording and storage never wait for it), it shows one site at a time (a second site is refused
meanwhile), at most 3 dialogs in 10 minutes, and **No** is the default button; a No holds until the bridge
restarts. The bridge listens on `127.0.0.1` only: `--host` with any other address is refused at start-up.

**Slow connections and long requests** (bridge 2026.11.30.3). Each capture or monitor connection has a queue of
its own, sent in order by a task of its own: one connection that cannot keep up no longer holds up the others'
audio. A connection whose oldest waiting message is 2 s old (or that has 16 MB waiting) is closed, and the studio
connects again. On the storage connection, requests that can take long (`choose-folder`, `vst3-editor`,
`vst3-scan`, `vst3-add-folder`, `vst3-describe`, `hash`, `copy`) run beside the others, so their answers can come
after the answers of later requests: every answer carries its request `id`. File writes and reads keep their order.

**Reconnecting** (the studio). A capture, monitor or storage connection that drops is opened again by the studio
after 1, 2, 4 ... seconds (at most 8 s; the monitor at most 15 s). The capture connection goes back into the same
audio input of the running engine, with the routing and multichannel tap sent again. While the studio needs the
bridge and a connection is down, a banner says so. Starting a recording waits up to 5 s for the storage
connection (rather than recording the stems in the browser), and stopping one up to 15 s (the bridge goes on
recording until the stop reaches it).

## Bridge -> studio (text frames, JSON)

**`bridge-info`** (hello, sent on connect and after any device / routing change):
`protocol`, `protocolVersion`, `bridgeVersion`, `capabilities[]`, `standby`, `deviceId`, `deviceName`,
`cleanName`, `hostApi`, `isAsio`, `isExclusive`, `sampleRate`, `channels`, `inputChannels[]` (channel
catalog), `routing {ch1, ch2}`, `devices[]`, `registeredAsioDrivers[]`, `blocksize`, `warning`,
`captureOpen` (the interface is open right now) and `holdDevice`.

**The interface opens on demand** (capability `capture-on-demand`): the bridge opens the selected interface
when a capture or monitor client connects or a recording starts, and releases it `--release-after` seconds
(20) after the last such client left, unless it records. Storage clients never open it. `--hold-device`
opens it at start-up and keeps it, as before. The storage hello carries `captureOpen` too.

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
- The resampling ratio follows the clock offset, not the delivery jitter. The fill is read as its
  low-water mark per ~85 ms window (bursts only add frames), and once per second the median of those
  minima feeds a two-state Kalman filter (buffer level, clock offset). Its gain falls as the offset
  estimate firms up, so it locks within seconds and then barely moves. The ratio is the offset estimate
  plus a slow (~90 s) pull of the level back to where it was after priming. It glides linearly between
  the once-a-second updates and is slew-limited to 100 ppm/s, within +/-1000 ppm overall (under 2 cents).
- 64-tap Kaiser windowed-sinc interpolation keeps the error below -100 dB up to 20 kHz and is exact at
  whole-sample positions.
- If delivery stalls longer than the buffer, the stall is counted and the buffer re-primes 50 % deeper
  (up to 250 ms) instead of inserting silence again and again. The learned clock offset is kept.

Measured end to end (stand-in bridge streaming exact tones from a clock 62.5 ppm fast, through the real
studio page): THD+N -110 dB median in 0.1 s windows (-130 dB in 25 ms windows), pitch steady to 15 ppm
within any second, no dropouts. The previous PI loop on the smoothed fill turned delivery jitter into
ratio swings of up to 1500 ppm within a second (audible flutter on held notes) and is replaced by this.

With a protocol-3 bridge the stems do not come from here: the bridge records them itself (next section). Only
with an older bridge are the stems recorded after the ingest, and then this protects them as well. The worklet reports
`asio-telemetry` about every 200 ms: `bufferedFrames`, `targetFrames`, `driftPpm` (the applied ratio,
interface vs. browser clock), `underruns`, `overflows`, `primed`. The studio adds stalls to the dropout
counter and publishes `ingest`, `bridge` and `bridgeStats` on `LiveStudioBridge.store`.

## Storage and bit-exact stems (protocol 3)

**The folder.** Every session lives in `<root>/Recordings/<YYYY-MM-DD>/<session-uid>/`, where `<root>` is
`E:\BhajanPlanner` when E: is a fixed local disk (the studio laptop's large "Personal" drive; C: is small), else
`<home>/Music/BhajanPlanner`, unless `--recordings-dir`, `BP_RECORDINGS_DIR` or the studio's folder button (a
native folder dialog on the laptop) chose another; the choice is remembered in the bridge config. Raw recordings
stay on this laptop: a network folder (`network`), a folder synced by OneDrive, Dropbox, Google Drive, iCloud or
Box (`cloud`) and a drive that is not one of the laptop's own disks (a USB stick, a cloud service's virtual drive:
`not_local`) are refused. A remembered folder that no longer qualifies is replaced by the default at start-up. The studio uses this folder by default whenever the bridge runs (no prompt),
before a folder picked in the browser and before the browser's private OPFS vault.

**The stems.** In bridge capture mode the studio asks the bridge to record. The bridge writes the routed CH1 /
CH2 blocks of the capture callback (the same samples that go into the BPAS packets) to
`Ch1_Vocals_DRY.wav` / `Ch2_Instruments_DRY.wav`, 24-bit PCM at the interface rate, from a writer thread:

- **Bit-exact**: 16- and 24-bit interface samples land in the files unchanged (one 2^23 scale, no resampling,
  on the interface clock). Measured on the USB codec: 0 of 2.9 million samples per stem off the 16-bit grid
  (through the browser's resampler it was 96%).
- **Crash-safe**: the WAV sizes are rewritten and the file is fsynced every second, so a crash or power cut
  loses at most about a second; on start the bridge repairs the header of any stem a crash left behind.
- **Independent of the browser**: a browser crash does not stop the recording. The reopened studio page sees
  it in the storage hello, takes it over, and Stop Recording finishes it (tested: no samples lost).
- `bridge-recording.json` (schema 2) next to the stems records the device (with its `endpointId`), routing,
  frames, drops, gaps, `stopReason` and `bitExact` (true for WASAPI exclusive, ASIO and the test source when each
  channel comes from one input pin; shared-mode capture goes through the Windows mixer, a "stereo" pick averages).
- **One take per folder**: `record-start` into a folder that already holds stems or a manifest is refused
  (`exists`) and the files are opened exclusively, so a take can never replace another. The studio starts each
  take in a folder of its own.
- **Never silently changed**: CH1 and CH2 are written together or not at all, so they stay sample-aligned. Audio
  that could not be written (the disk too slow for the queue, a failed write) becomes silence of the same length
  in its place, so the stems keep real time, and each such stretch is listed in `gaps`
  (`[{atFrame, frames, reason}]`). A start that receives no audio within 1.5 s is undone (`busy`), and a hot-plug
  or a routing change never switches the interface during a recording (it is applied after Stop).
- **Disk space**: refused to start below 3 GB free; while recording, `lowSpace` below 2 GB, and below 256 MB the
  bridge stops by itself (`stopReason: "disk_full"`) with both stems closed as valid WAVs.
- **Long takes**: before a stem would pass the 4 GB WAV limit (about 8 hours) both continue in numbered segments
  (`Ch1_Vocals_DRY.part2.wav`, ...), listed with their frames and fingerprints in `segments`.
- **Fingerprinted**: the writer keeps a SHA-256 of each stem's PCM as it writes it (`pcmSha256` in
  `bridge-recording.json` and in the `record-stop` answer's `files`). At Stop the studio asks the bridge to
  hash the files on disk (`hash`) and compares: equal means the stems hold exactly what was captured.
- The browser writes everything else of the session into the same folder: `project.json`, the live stream
  copy `Live_Reference.mp3`, waveform caches, the DAW project and the rendered final master.

**Requests** (text, studio -> bridge): `{"type": "req", "id": n, "op": ..., ...}`, answered by
`{"type": "res", "id": n, "ok": true|false, ...}` (`error` and `code` when not ok: `not_found`,
`type_mismatch`, `busy`, `exists`, `disk_full`, `cloud`, `network`, `not_local`, `no_device`, `invalid`, `io`). Paths are lists of names
relative to the root (letters, digits, `space _ . ( ) -`; nothing can leave the root).

| `op` | Fields | Answer |
|---|---|---|
| `info` | | `storage {path, freeBytes, lowSpace}`, `recording` |
| `stat` | `path` | `kind` (`file` / `directory` / null), `size`, `mtime` |
| `list` | `path` | `entries [{name, kind, size, mtime}]` (swap files hidden) |
| `mkdir` / `truncate` / `remove` | `path` (+ `size` / `recursive`) | |
| `copy` / `move` | `path`, `to` | `move` fsyncs, then replaces atomically |
| `read` | `path`, `offset`, `length` (max 8 MB) | binary `BPFR` frame |
| `hash` | `path` | `size`, `sha256` (whole file); for a WAV also `pcmSha256`, `pcmBytes` (its data chunk only). Capability `hash`; read in 4 MB pieces, no bytes cross the socket |
| `record-start` | `sessionDate`, `sessionUid` | `recording {state, frames, bitExact, freeBytes, lowSpace, path}` (refused below 3 GB free, or `exists` for a folder that holds a take) |
| `record-stop` / `record-status` | | `recording {state, frames, seconds, capturedFrames, droppedFrames, unwrittenFrames, writeErrors, lastError, gaps, segment, freeBytes, lowSpace, stopReason, files}`. `stopReason`: `stopped`, `disk_full` or `error`. When a recording ends by itself the bridge sends `bridge-info` and `storage-info` again |
| `choose-folder` | | opens the folder dialog on the laptop; `changed`, `storage` |
| `trash` | `path` = `Recordings/<date>/<uid>` | the studio's "Delete": moves the session to `Deleted/<date>/<uid>` (then `_2`, `_3`, ...) in one rename, nothing is erased; `path` of the new place. Never the folder being recorded (`busy`). Capability `trash` |
| `adopt-swaps` | `path` = a `<stem>.parts` folder | crash recovery of browser-written stems: a `<part>.<random>.bpswap` (a part that was still open when the page died) whose part is missing or shorter becomes the part; `adopted`. Capability `adopt-swaps` |
| `shutdown` | | the bridge stops (`stopping: true`). Capability `shutdown`; only for a connection **without an Origin header** (a program on this laptop: the launcher), never while it records or a VST3 render runs (`forbidden` / `busy`) |

**Binary frames**: `BPFR` | u32 id | bytes (read reply); `BPFW` | u32 id | u32 json length | `{"path", "offset"}` |
bytes (write, answered with `res`). The studio's folder handles (`live-stream-bridge-storage.js`) write to a
`<name>.<random>.bpswap` file and `move` it into place on close, the same commit-on-close behaviour as the
browser's own file streams.

**Limits on what a page can write** (error `code` in brackets):
- no name of a plugin or a program anywhere in a path: `.vst3` (a VST3 bundle is a folder), `.dll`, `.exe`,
  `.bat`, `.ps1`, `.js` and the like (`forbidden`);
- a write starts at most at the file's current end (no holes), files are at most 16 GB (`too_large`), and a
  write that would leave less than 1 GB free on the recordings drive is refused (`no_space`);
- `truncate` only shortens a file (or makes an empty one);
- while a take records, its stems (every segment, and the names the next segments will use), its manifest
  and the folders that hold it cannot be written, truncated, copied over, moved or removed (`busy`).

**Test source** (`--test-source`): CH1 = 1 kHz triangle at -6 dBFS (48-sample period), CH2 = xorshift32 noise
(seed 0x2545F491) at about -18 dBFS, exact 16-bit values paced in real time. Tests regenerate it and compare
every recorded sample.

## VST3 plugins

The bridge can host VST3 plugins for the DAW (capability `vst3`). It needs the `pedalboard` package in the
bridge's Python (`pip install pedalboard`); without it everything else works and `vst3-status` says why
plugins are unavailable.

- **One process per plugin.** Each plugin is loaded in a worker process (`bp_bridge/vst3_worker.py`). A
  plugin that crashes or stops answering (120 s per chunk) only ends its own session; the bridge and any
  recording carry on. At most 8 sessions; one idle for 5 minutes is closed.
- **Which files may load.** Only `.vst3` plugins inside the standard folders
  (`%CommonProgramFiles%\VST3`, `%LOCALAPPDATA%\Programs\Common\VST3`) or a folder added with
  `vst3-add-folder`, which opens a folder dialog of its own on the laptop and is remembered in the bridge
  config (`vst3Dirs`). A page cannot name an arbitrary file. A plugin folder never overlaps the recordings
  folder (which pages can write to): such a folder is refused, an older one that came to overlap it is left
  out, no plugin inside the recordings folder ever loads, and a recordings folder that overlaps a plugin
  folder is refused too.
- **State.** `state` is the plugin's complete saved state, base64; `params` is `{parameter id: 0..1}`
  applied on top. The DAW stores both in the rack slot, so a project reopens with the plugin as it was.

Requests on the storage channel (`?mode=storage`), same `req` / `res` shape as above; error codes
`unavailable`, `forbidden`, `busy`, `closed`, `crashed`, `timeout`, `plugin`, `invalid`:

| `op` | Fields | Answer |
|---|---|---|
| `vst3-status` | | `vst3 {available, reason, folders, sessions}` (also in the storage hello) |
| `vst3-scan` | | `plugins [{path, name}]` |
| `vst3-add-folder` | | folder dialog on the laptop; `changed`, `vst3` |
| `vst3-describe` | `path`, `state?`, `params?`, `pluginName?` | `plugin {name, manufacturer, version, isEffect, latencySamples, parameters [{id, name, value, text, units}], state}` |
| `vst3-editor` | same | opens the plugin's own window on the laptop; answers with `plugin` when it is closed |
| `vst3-open` | same + `sampleRate`, `channels` | `session`, `plugin` |
| `vst3-close` | `session` | `closed` |

**Audio**: `BPFW` | u32 id | u32 json length | `{"op": "vst3-process", "session", "last"}` | interleaved
float32 frames (at most 64 MB), answered by `BPFR` | u32 id | interleaved float32. A plugin with latency
returns fewer frames than it was given until the chunk marked `last`, which flushes the rest: the total
returned equals the total sent and is aligned with the input (the plugin's latency is already removed).
