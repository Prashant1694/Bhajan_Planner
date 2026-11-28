# Live Studio architecture

The Live Studio (`/admin/live-stream`) records, broadcasts, edits and publishes devotional sessions from
one laptop. This document describes how it is built. The bridge wire format is in
[bridge-protocol.md](bridge-protocol.md); the refactoring history and status are in
[studio-refactor-plan.md](studio-refactor-plan.md).

## Ground rules

These shape every part of the design:

- **Two channels.** The mixer sends **CH1 Vocals** and **CH2 Instruments** to a USB interface. They stay
  separate from the input pins to the DAW.
- **Raw stays local.** Raw CH1/CH2 stems, the live stream copy and project files are stored on the laptop's
  SSD only. Nothing raw is ever uploaded, and there is no code path to upload it.
- **One upload, by hand.** Only the final rendered master goes to Cloudflare R2, and only when the operator
  presses *Upload* after rendering and previewing it.
- **Laptop computes, servers relay.** All audio processing runs on the laptop (browser + local bridge).
  Railway signs R2 upload URLs, stores database rows and forwards the already-encoded live MP3 to
  listeners. Cloudflare only stores the final file.

## Big picture

```
 Mixer CH1 / CH2 ──► USB interface ──► local bridge (Python, ws://127.0.0.1:17940)
                                          │ BPAS audio packets + levels / device info
                                          ▼
 ┌────────────────────────── Studio page (browser) ──────────────────────────┐
 │ bp-asio-ingest worklet: jitter buffer + clock-drift compensation          │
 │        │                                                                  │
 │        ├──► raw tap (before trim/EQ) ──► bp-dry-capture ──► recorder ──► SSD (raw stems, 30 s segments)
 │        │                                                                  │
 │        └──► CH1 / CH2 strips ──► master bus ──► bp-pcm-capture ──► MP3 encoder worker
 │             (EQ + shared strip dynamics)                              │          │
 │                                                                       │          └──► SSD stream copy
 │ DAW: raw stems ──► edit / mix / master ──► render ──► preview ──► Upload ─────────────┐
 └───────────────────────────────────────────────────────────────────────┼──────────────┼┘
                                                                         │ ingest WS    │ presigned PUT
                                                                         ▼              ▼
                                          Railway: relay ──► listeners      Cloudflare R2 (final master)
                                          (MP3 fan-out, status events,      + SessionAudio / timestamps
                                           SessionAudio DB rows)              rows on Railway
```

Without the bridge, the browser captures through `getUserMedia` instead of the ingest worklet; the rest is
the same. Recording raw stems requires a verified two-channel source (see *Soundcheck*).

## Browser modules

All live in `public/js/`. Logic modules are DOM-free, load in the browser and in Node (UMD), and have
their own tests. The two UI files (`live-stream-studio.js`, `live-stream-daw-ui.js`) render the current
interface and wire events to the modules; the planned UI redesign replaces them and binds to the modules
and the store instead.

| Module | Responsibility |
|---|---|
| `live-stream-dsp.js` (`LiveStreamDsp`) | All DSP maths: filters, EQ, the shared strip dynamics (gate, de-esser, compressor, true-peak limiter), console EQ/dynamics DAW plugins, offline FX racks, loudness (BS.1770), drift compensator. Also loaded into the AudioWorklet scope. |
| `live-stream-worklet.js` | AudioWorklet processors: `bp-pro-dsp` (strip dynamics), `bp-dry-capture` (raw tap + sample clock + channel correlation), `bp-pcm-capture` (master to MP3 + loudness telemetry), `bp-asio-ingest` (bridge input). |
| `live-stream-schema.js` (`LiveStreamSchema`) | Versioned stored formats: console settings (v2) and DAW projects (v4), with migrations and validation. Shared with the server. |
| `live-stream-graph.js` (`LiveStudioGraph`) | Builds the live audio graph and applies console settings to it. |
| `live-stream-broadcast.js` (`LiveStudioBroadcast`) | Broadcast state machine: go live, ingest socket, reconnect, stop. |
| `live-stream-bridge-protocol.js` | Bridge packet parsing, message routing, commands, version check. |
| `live-stream-store.js` (`LiveStudioStore`) | Observable studio state + lifecycle (`dispose()`). |
| `live-stream-meters.js` | Meter maths (peak/RMS, gain reduction, short-term LUFS). |
| `live-stream-recorder.js` (`LiveStudioRecorder`) | SSD recording (raw stems, stream copy), crash recovery, session vault. |
| `live-stream-r2-upload.js` | Final-master publishing: direct-to-R2 upload (parts four at a time; with the session journal an interrupted upload continues where it stopped), checksum computed in pieces, offline queue, publish call. |
| `live-stream-session-journal.js` (`LiveStreamSessionJournal`) | The session journal (`session-journal.json` in the session folder): stems checked, console settings, project saved, the render (format, checksum, quality checks), an upload in progress, the publish. Written one change at a time. |
| `live-stream-finish-session.js` (`LiveStreamFinishSession`) | Export formats, stem verification (format, sample alignment, fingerprints), lining up the live stream copy with the stems. |
| `live-stream-markers.js` (`LiveStreamMarkers`) | Bhajan markers suggested from the gaps in the instruments channel and the plan; checks before publishing; end times. |
| `live-stream-quality-gate.js` (`LiveStreamQualityGate`) | The checks before upload, judged on what listeners will hear (lossy files decoded again). |
| `live-stream-export-sinks.js` (`LiveStreamExportSinks`) | One sink per export format (WAV, FLAC, MP3, AAC in .m4a, Opus), written into the session folder while the master renders; lossy sinks decode their own output for the gate. |
| `live-stream-flac.js` (`LiveStreamFlac`), `live-stream-flac-worker.js` | FLAC encoder and decoder (own implementation, no WASM): every frame decoded again while encoding; cross-checked against libFLAC 1.4.2. |
| `live-stream-containers.js` (`LiveStreamContainers`) | Ogg Opus and M4A writers for WebCodecs packets, incremental SHA-256, MP3 frame splitter. |
| `live-stream-soundcheck.js` | Channel-isolation check (mono duplication detection) gating raw recording. |
| `live-stream-wav-utils.js` | WAV encode/decode, dithering, resampling (32-tap windowed sinc; for the usual rate pairs such as 48 -> 44.1 kHz the weights are computed once per pair, 147 phases there; other ratios, such as the editor's pitch shift, compute them per sample), marker CSV. |
| `live-stream-daw-engine.js` | DAW model: clips, tracks, FX racks, automation, markers, undo/redo, project manifest. |
| `live-stream-fx-core.js` (`LiveStreamFxCore`) | Every effect as a stateful block processor (state kept between blocks, live parameter changes, latency, sidechain), the FFT convolver and the loudness leveler. Used by the mix engine and, in the AudioWorklet, by the live loudness target. The convolver (reverb, linear-phase EQ) has no latency: a 64-tap direct head, then FFT partitions of 64 to 16384 samples; both channels share one complex FFT, and the spectra stay in bit-reversed order (no permutation passes). |
| `live-stream-mixer.js` (`LiveStreamMixer`) | Mixer model: buses, routing, sends, sidechain, post-fader strip, automation clips, mute/solo, routing validation, plugin delay compensation. |
| `live-stream-mix-engine.js` (`LiveStreamMixEngine`) | Renders the project block by block (clips, tracks, buses, master). The one renderer behind preview, export and freeze. Also renders one track's chain on its own (`segment`, for an export worker) and takes such a chain back in place of computing it (`remote`). |
| `live-stream-parallel-mix.js` (`LiveStreamParallelMix`), `live-stream-mix-worker.js` | The export on several cores: which tracks go to workers and where a heavy rack splits, the workers' pipelines, and the segment server each worker runs. Bit for bit the same mix as one core. |
| `live-stream-paged-pcm.js` (`LiveStreamPagedPcm`) | A WAV stem read from its file a page at a time, with exactly the DAW decoder's samples: how an export worker reads a stem without a copy in memory. |
| `live-stream-audio-editor.js` (`LiveStreamAudioEditor`) | Editor tools on plain audio: normalise, fades, reverse, declick, noise reduction, time-stretch / pitch, zero-crossing cuts, silence detection. |
| `live-stream-vst3.js` (`LiveStreamVst3`) | VST3 slots: talks to the bridge's plugin host. The export streams each slot through the plugin in step with the mix; the preview pre-renders the slot (a 10-minute window of a long session). |
| `live-stream-master-stream.js` (`LiveStreamMasterStream`) | The export rendered in pieces (loudness pass, then the file), so a long session is never held in memory whole; same samples as the whole-buffer path. |
| `live-stream-daw-media.js`, `live-stream-export.js` | DAW waveform data / WAV decoding (in slices). A mono stem whose samples all lie on the 16-bit grid is held as 16-bit integers (`CompactPcm`, half the memory of float32, the same samples); any other stem is float32. MP3 export through the encoder worker (whole or streamed). |
| `live-stream-ui-kit.js` | UI helpers shared by the studio and the DAW. |
| `live-stream-encoder-worker.js` | LAME MP3 encoder (Web Worker). |
| `live-stream-bridge-socket-worker.js` | The bridge's live-input socket (Web Worker): audio goes straight to `bp-asio-ingest`, off the page's main thread. |

Load order matters and is set in `views/admin-live-stream.ejs`: `wav-utils`, `soundcheck`, `dsp`,
`schema`, then the logic modules, `containers`, `r2-upload`, `bridge-storage`, `session-journal`, `recorder`,
`daw-engine`, `fx-core`, `mixer`, `mix-engine`, `paged-pcm`, `parallel-mix`, `vst3`, `audio-editor`, `master-stream`, `flac`, `markers`,
`quality-gate`, `finish-session`, `export-sinks`, `daw-ui`, `studio`. Each script
URL carries a `?v=` cache version; bump it whenever the file changes, or browsers keep the old copy (the
worklet depends on matching `live-stream-dsp.js` code).

The studio exposes `window.LiveStudioBridge` (used by the DAW): `getActiveFxConfig()`, timestamps,
`setReadyPublishFile()`, the input channel catalog and `store`.

## Live signal path

Per channel (built by `live-stream-graph.js`):

```
input pins ─► pin gains (routing) ─┬─► raw capture (CH1 = input 0, CH2 = input 1 of bp-dry-capture)
                                   └─► Trim ─► HPF ─► HPF (24 dB) ─► LPF ─► low shelf ─► mid ─► high shelf
                                        ─► strip dynamics (bp-pro-dsp) ─► fader ─► mute ─► pan ─► mix
mix + reverb return ─► master 5-band EQ ─► loudness target ─► master dynamics (glue + true-peak limiter) ─► output
    output ─► monitor (earphones, PFL solo) and ─► broadcast mute ─► bp-pcm-capture ─► MP3 encoder
```

- Console settings reach the processors through one mapping (`mapLiveChannelToStrip`,
  `mapLiveMasterToStrip`), so the DAW import gets exactly the live strip.
- If AudioWorklet is unavailable, native nodes replace the dynamics, connected instead of the worklet,
  never in series with it.
- **Loudness target** (`bp-loudness-leveler`, the FX core's leveler): rides the master slowly towards the
  chosen loudness (default -16 LUFS) so the stream is as loud as the archive; gated, so silence and room
  noise are not turned up; the limiter after it catches peaks. The raw stems are tapped long before it.
  The audio thread loads `live-stream-dsp.js`, `live-stream-fx-core.js`, then `live-stream-worklet.js`;
  without the FX core the chain simply has no leveler.
- **Bridge input** (`bp-asio-ingest`): bridge packets arrive in bursts and on the interface's clock. A
  jitter buffer (64 ms target) plus a resampling ratio that follows the clock offset (a Kalman tracker on
  the buffer's low-water mark, slew-limited, at most +/-1000 ppm) keeps playback continuous without pitch
  flutter; stalls re-prime with a deeper buffer instead of inserting silence repeatedly. See
  [bridge-protocol.md](bridge-protocol.md#in-the-browser-ingest). The socket lives in a worker
  (`live-stream-bridge-socket-worker.js`) that posts the audio to the worklet through its own MessagePort, so
  a long task on the page (a DAW render, loading a session, a background tab) cannot starve the live input:
  measured, a page blocked for 3 s caused 0 underruns (the old on-page path: one per block, and the buffer
  grew to 216 ms). `localStorage.bpBridgeInputOnPage = "1"` brings the old path back for comparison.

## Recording (SSD)

With the local audio bridge running (protocol 3), sessions go to a visible folder on the laptop,
`E:\BhajanPlanner\Recordings\<date>\<uid>\` by default on the studio laptop (`<home>/Music/BhajanPlanner` on
a computer without a fixed E: drive; never OneDrive), reached through the bridge's
storage channel without any prompt, and in bridge capture mode **the bridge records CH1 / CH2 itself,
bit-exact and crash-safe**, independent of the browser. Details: [bridge-protocol.md](bridge-protocol.md#storage-and-bit-exact-stems-protocol-3).
Without the bridge, the browser records the stems into a folder picked with the browser's folder dialog or its
private OPFS vault, as described below.

```
<picked folder or browser vault>/BhajanPlanner/Recordings/<YYYY-MM-DD>/<session-uid>/
  Ch1_Vocals_DRY.wav, Ch2_Instruments_DRY.wav    raw stems, 24-bit / 48 kHz mono each
  <stem>.wav.parts/                              while recording: committed 30 s segments + format.json
  Live_Reference.mp3, live-stream.json           live stream copy (exact broadcast bytes) + its info
  project.json                                   recording manifest (raw flag, frames, verification, timestamps)
  project.checkpoint.json                        rewritten every 15 s while recording
  bridge-recording.json                          the bridge's stems: device, frames, bitExact, pcmSha256
  session-journal.json                           where the session stands (see "Finish Session" below)
  daw-project.json                               DAW project (edits, FX, markers)
  final-master.wav / .flac / .mp3 / .m4a / .opus rendered final mix (one per format, written while rendering)
  waveform-cache/, <date>_Audition_Markers.csv
```

- **Crash safety.** A browser file stream only commits on `close()`, so stems are written as 30 s parts
  that are closed as they fill, and stitched on stop. After a crash or power loss, the parts are rebuilt
  into valid WAVs the next time the vault is listed or loaded (at most the open segment is lost).
- **Raw means raw.** The raw tap sits before trim, EQ and dynamics. Recording stems requires a verified
  two-channel source: the soundcheck blocks recording if both inputs carry the same (mono-summed) signal.
- **Stream copy.** While live, every encoded MP3 chunk is also written to the session folder, including
  during network outages; stems recorded while live join the same session folder.

## DAW and publishing

**Finish Session (Phase 8).** From Stop to published, every step is recorded in the session's journal
(`session-journal.json`, `live-stream-session-journal.js`), so the recordings list can show where a session
stands ("Stems verified", "Rendered", "Upload stopped at 37 of 120 parts", "Published") and reopening it
carries on:

- **Stop**: both stems are checked: WAV format, the same number of frames (sample-aligned) and a SHA-256
  of their PCM. In bridge mode the bridge fingerprints the stems while writing them and hashes the files on
  disk, so "identical to what was recorded" is proven without the browser reading the files. The console
  settings of the session are saved with it.
- **Open in the DAW**: the stems are checked again against the journal (a stem changed or damaged since is
  reported). Then the saved project is restored, or the mix starts from the session's own console settings.
  If there are no markers, bhajan starts are suggested from the gaps in the instruments channel (the
  harmonium and tabla stop between bhajans even while someone speaks) and given that date's plan in order,
  with end times, marked "suggested" until confirmed. The live stream copy is lined up with the stems
  (level envelopes cross-correlated, coarse then to 10 ms); key B plays it at the same moment instead of
  the edit (A/B). A render already in the folder is offered to the Upload button again.
- **Render**: WAV 16/24, FLAC 16/24, MP3, AAC (.m4a) or Opus, written into the session folder while the
  master renders (`live-stream-export-sinks.js`). FLAC is encoded in a worker by the studio's own codec,
  every frame decoded and compared as it is made, and the finished file read back from the SSD and its
  MD5 checked. AAC and Opus come from the browser's encoders (WebCodecs), packed into M4A (with an edit
  list for the encoder delay) and Ogg; options this browser cannot make are disabled.
- **Quality gate** (`live-stream-quality-gate.js`), on what listeners will hear: the lossy formats are
  decoded again while they encode and that audio is measured. The checks are loudness within 1 LU of the
  target, the decoded true peak under the ceiling, no clipped samples, no digital silence inside the
  programme, the length, the stems' check, and the markers (every planned bhajan once, in order, inside the
  audio). A failed check makes Upload ask first and names the fix (e.g. a lower ceiling for a lossy file).
- **Upload**: the checksum is computed in pieces (by the bridge for files in its folder), four parts go up at
  a time, and every finished part is recorded. A dropped connection is waited out, and a reload or a stop
  continues with the parts already on R2. A file already uploaded whose publish failed is only published.
  The queue keeps a reference to the session folder, not a copy of the file in the browser (on C:).

1. *Edit in DAW* loads both raw stems as tracks. *Import live mixer* adds `console_eq` and
   `console_dynamics` slots reproducing the live strips exactly, plus faders, pan, polarity and trim.
2. The operator edits, adds bhajan markers (linked to the plan by `submission_id`), mixes and masters.
   Preview, render and input monitoring load the strip worklet into their audio contexts.
3. *Render* writes the final file to the SSD and loads it into the preview player. Nothing uploads.
   Preview, render and freeze all go through the mix engine (below), so the file is the mix that was heard.
   **Long sessions:** stems in the bridge's folder are read on demand (`LazyBridgeFile`, not copied into the
   browser) and decoded in slices straight into the AudioBuffer; the export (`live-stream-master-stream.js`)
   renders the mix in 4-second pieces, twice for a loudness target (measure, then gain -> true-peak limiter
   -> [44.1 kHz] -> encoder), with pass 1's mix kept in a temporary file in the session folder so pass 2
   reads it back instead of rendering again. The master, in any format, is written into the session folder
   as it is made.
   The result is sample-identical to the whole-buffer path (tests/studioMasterStream.test.js and the browser
   test). Memory is then the decoded stems plus small buffers, instead of the stems plus several full-length
   copies of the mix. Stems recorded by a 16-bit interface (this laptop's USB codec; the bridge stores its
   samples bit-exact in 24-bit files) are held as 16-bit integers: 11.5 MB per minute for both stems, about
   1.4 GB for two hours, against 23 MB and 2.8 GB as float32. The mix engine reads them as `k / 32768`, which
   is exact, so the mix is bit-identical (`localStorage.bpDawFloatStems = "1"` forces float32 for comparison).
   **Several cores:** the export hands each track whose stems are files (`LiveStreamParallelMix`) to a Web
   Worker (`live-stream-mix-worker.js`): the worker renders the track's clips, volume / pan and rack block by
   block on the mix's own clock, and a heavy rack is split between two workers (the reverb gets one of its
   own). The page's mix takes those blocks in place of computing them (`remote`), with delay compensation
   computed on the whole project, so the master is bit for bit the one-core master. Workers read the stems
   page by page from the files (`LiveStreamPagedPcm`, over the bridge for the recordings folder): no copy
   in memory. A track with an edited or imported (non-WAV) source, a VST3 slot, a sidechain key into its rack
   or a frozen state stays on the page; a worker that fails makes the export start again on one core.
   `localStorage.bpDawSerialExport = "1"` keeps it on one core.
4. *Upload* (`live-stream-r2-upload.js`): the browser asks Railway for presigned URLs and PUTs the file
   straight to R2 (multipart above 8 MB), then calls `/r2/publish`. The server
   (`services/r2UploadService.js`) upserts `SessionAudio` for the session date (idempotent on retry),
   replaces the bhajan timestamps, records the revision on the `StudioProject` and optionally notifies
   devotees. Failed or offline uploads are queued for *Retry Queued Uploads*: a file in the session folder
   is reopened from there, and only a small file with no other home is kept in IndexedDB.

**Mix engine.** A strip is a track, a bus or the master:

```
clips ─► polarity ─► volume % / mute / solo ─► pan ─► FX rack (up to 10 slots) ─► stereo separation
      ─► post pan ─► fader dB ─► output (a bus, the master, or nowhere) and sends
```

Buses and the master take what is routed into them. `live-stream-mixer.js` validates the routing (no
loops, audio only into buses or the master), orders the strips and works out the delay each connection
needs so that paths with different effect latency meet in time (plugin delay compensation, sidechain keys
included). `live-stream-mix-engine.js` then renders in fixed 256-frame blocks on a 64-bit bus, evaluating
automation per block; the result does not depend on how the caller splits its requests. Preview renders
0.3 s ahead and queues the chunks on the audio clock; edits made while playing are picked up without
resetting the effects. Frozen tracks and VST3 slots enter as pre-rendered audio (`frozen`, `prefix`). The
old Web Audio graph remains as a fallback for shuttle speeds other than 1x.

**VST3.** The bridge hosts plugins (see [bridge-protocol.md](bridge-protocol.md#vst3-plugins)); the DAW
renders what reaches a VST3 slot, sends it through the plugin and resumes the chain from there. The export
streams it (`createStreamedExternalFx`): a second of the slot's input at a time goes through the plugin in
step with the mix, so a three-hour session never holds the slot's audio whole; the chunks, the final flush
and the wet / dry mix are the pre-render's, so the file is the same sample for sample. Every plugin is loaded
once before the export starts, and one that cannot be loaded is left out only if the user agrees. The
preview pre-renders the slot; for a session longer than 10 minutes it renders 10 minutes from where Play
was pressed (with 10 s before it) and stops there (Play goes on from that point).

R2 keys are `recordings/<date>/<session>/final-master.<ext>`. The server refuses any key outside
`recordings/`, raw or live-copy file names, non-audio types and non-final roles. The bucket's CORS policy
must allow PUT from the app origin and expose `ETag` (see the plan, *Required one-time setup*).

## Broadcast and relay

- **Studio side** (`LiveStudioBroadcast`): `idle -> starting -> live <-> reconnecting -> stopping -> idle`.
  `POST /api/admin/live-stream/start` returns an ingest token; the encoder's MP3 goes over
  `wss://<host>/ws/live-stream/ingest?token=...`. Reconnects back off from 1 s to 15 s. Stop flushes the
  encoder, closes the socket, tells the server, then finalizes the SSD copy. A window superseded by
  another studio window (close code 4001) stands down.
- **Server side** (`services/liveStreamService.js`): validates the token, fans the MP3 out to listeners
  (`GET /api/live-stream/audio`), keeps a short burst buffer for new listeners, and pushes status over
  server-sent events (`GET /api/live-stream/events`). A heartbeat terminates broadcaster connections that
  stopped answering; a disconnected broadcaster has 25 s to reconnect before the stream ends. The public
  status includes `sourceState`: `offline`, `waiting` (no broadcaster connected), `live`, `stalled`
  (connected, no audio for 5 s).

## Stored formats and versions

| Format | Where | Version | Defined in |
|---|---|---|---|
| Console settings | presets (DB), console state, project manifests | 2 | `live-stream-schema.js` |
| DAW project | `StudioProject` rows, `daw-project.json` | 4 | `live-stream-schema.js`, `live-stream-daw-engine.js`, `live-stream-mixer.js` |
| Recording manifest | `project.json` in the session folder | "2.0" | `live-stream-recorder.js` |
| Session journal | `session-journal.json` in the session folder | 1 | `live-stream-session-journal.js` |
| Bridge protocol | local WebSocket | 3 | `scripts/bp_bridge/protocol.py`, `live-stream-bridge-protocol.js` |

Readers always migrate: older files upgrade on load, damaged values are repaired before they reach the
DSP, and files from a newer app version are refused with a clear message instead of being half-read.
When a format changes, add a migration step and bump its version.

## Tests

`npm test` runs everything (Node test runner; the Python bridge tests run from `tests/bridgePython.test.js`
and are skipped without Python).

| Area | Tests |
|---|---|
| DSP: live == DAW render, golden hashes from the original worklet | `studioDspParity`, `studioConsoleStrip` |
| Live graph wiring (mock AudioContext records every connection) | `studioLiveGraph` |
| Effect processors: identical to the offline functions, block-size independent, new stages; the stereo convolver against direct convolution | `studioFxCore` |
| Stems as 16-bit integers: the decoder's samples, the switch to float32, bit-identical mix / waveforms / markers / alignment | `studioCompactStems` |
| Export speed: the table-driven resampler gives the former samples; speed floors for it and the reverb convolver | `studioPerformance` |
| Mixer rules and the rendered mix (routing, delay compensation, automation, freeze, speed) | `studioMixer` |
| Editor tools; VST3 slots against a fake bridge, the streamed export equal to the pre-render | `studioAudioEditor`, `studioVst3` |
| The export on several cores: the paged stem reader, the plan, bit-identical mixes and masters, a failing worker | `studioParallelMix` |
| Bridge ingest jitter buffer / drift | `studioDriftCompensator` |
| Recording crash safety, stream copy, upload guard | `studioRecorderCrashSafety` |
| Broadcast state machine, relay health, R2 service | `studioBroadcast`, `studioServerPhase5` |
| Formats and migrations | `studioSchema` |
| Bridge protocol (incl. packets packed by Python), Python routing / version / names, storage, VST3 host; the launcher (links, setup against a fake registry, a real bridge started and stopped, the interface opened only while used) | `studioBridgeProtocol`, `tests/python/` |
| No undefined variables in any studio script (ESLint `no-undef`) | `studioNoUndefinedRefs` |
| Finish Session: journal, stem checks, alignment, markers, quality gate, resumable upload | `studioSessionJournal`, `studioFinishSession`, `studioMarkers`, `studioQualityGate`, `studioUploadResume` |
| Export formats: FLAC codec, Ogg / M4A writers and SHA-256, the sinks with fake WebCodecs | `studioFlac`, `studioContainers`, `studioExportSinks` |
| Stems -> render -> gate -> upload cut off and continued -> published (real server code, test DB, fake bucket) | `studioFinishSessionPipeline` |

Worklet processors run in Node through `tests/helpers/workletHarness.js`. Older source-contract tests read
each UI file together with its extracted modules (`tests/helpers/studioSources.js`).

**Changing DSP on purpose.** The golden hashes in `studioDspParity` pin the live sound bit for bit. If a
change is meant to alter the sound, update the hashes in the same commit and say why in the message.

## Operating notes

- **Bridge:** it runs on the studio laptop (it needs the audio interface and the recordings drive; never on
  Railway). One-time setup per Windows user, no administrator rights: double-click
  `scriptssetup-bridge-launcher.cmd`. It registers the `bhajan-bridge://start` link (the studio's **Start
  bridge** button opens it; Chrome asks once), adds Start menu > Bhajan Planner (start, stop, restart,
  status, logs) and, if chosen, starts the bridge at sign-in. The launcher (`scripts/bridge_launcher.pyw`,
  `scripts/bp_bridge/launcher.py`) runs one bridge, hidden, logging to `%LOCALAPPDATA%BhajanPlannerlogs`;
  Stop asks the bridge, which refuses while it records. A link can only start the bridge. The bridge opens
  the audio interface only while the studio is connected or a recording runs (released 20 s after the
  studio leaves; `--hold-device` keeps it open), so a bridge that runs all day leaves the interface to other
  programs. By hand: `python scripts/local_asio_bridge.py` (`--list` to see devices). Undo the setup:
  `scriptssetup-bridge-launcher.cmd uninstall`. The studio warns when the bridge is older or newer than the
  page.
- **R2:** set the bucket CORS policy once; without it, uploads fail with a clear error (there is no
  server fallback by design).
- **Deploys:** bump the `?v=` versions of changed studio scripts in `views/admin-live-stream.ejs`.
