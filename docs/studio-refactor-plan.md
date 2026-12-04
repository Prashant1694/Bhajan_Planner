# Studio Module — Refactoring Plan (non-UI)

Scope: audio engine, recording, broadcast, DAW logic, bridge, server. UI redesign is on hold; this plan
creates the clean state/logic layer the future UI will bind to. No feature removal.

## Status at a glance

| Phase | What | Status |
|---|---|---|
| 0 + 1 | Test safety net; crash-safe raw stems, live stream copy, final-only uploads | Done (`5fcb227`) |
| 2 | One DSP implementation; exact live strips in the DAW; versioned formats | Done (`9576f72`, `d05c92e`) |
| 3 | Logic out of the UI files into tested modules | Done (`e8e40a7`) |
| 4 | Bridge: jitter buffer + drift compensation, protocol v2 | Done (`0cfa2c6`) |
| 5 | Server: R2 upload service, limits, relay health | Done (`27b716e`) |
| 6 | Docs (architecture, bridge protocol, README) and dead code | Done |
| E2E | End-to-end browser test pass on the laptop + fixes for what it found (section 2b) | Done (`154e574`) |
| 6b | Bit-exact stems recorded by the bridge; default recordings folder on the SSD via the bridge (section 2c) | Done |
| 7a-d | Mixer engine (buses, sends, sidechain, automation clips, delay compensation), one DSP core for preview and export, audio editor tools, VST3 host in the bridge, live loudness target | Done (`6719ba9`; section 5b, Phase 7) |
| 7e | The FL Studio-style interface for all of the above | First pass of the UI redesign done: night-sky / sunrise themes, devotional header artwork, Live Console in signal order, DAW transport and timeline restyled (section 5g); not committed, waiting for review |
| Test pass | Phase 7 tested in the real page; default folder moved to E:; live input off the main thread; long sessions (section 5c) | Done (`6719ba9`), except a real VST3 plugin (needs pedalboard) |
| 8 | Finish Session: verified stems, the DAW opens ready to edit, FLAC / AAC / Opus export, quality gate, resumable upload, publish (Phase 3b, never built until now; section 5d) | Done (`31aa3df`) |
| 9 | Long sessions: exports 27% faster (reverb 2.2x, 44.1 kHz conversion 31x), stems at half the memory, the same sound (section 5e) | Done (`e6e7f0e`) |
| 10 | Final engine phase before the UI redesign: the bridge starts with one click (or at sign-in) and holds the interface only while used; exports on several cores (20 min: 128 s -> 80 s, the same master); VST3 streamed on whole sessions; two hours end to end (section 5f) | Done |

| 11 | **The DAW removed** (2026-12-04, the user: "I would edit the raw recorded stems in my licensed DAW as it's actually easier"): the multitrack editor, its engine, mixer, renders and exports, the quality gate, the finishing row, the server's studio projects and the bridge's VST3 host are gone. The live console, the broadcast, the bit-exact stems and the stem check stay as they were. In the DAW's place, **Publish**: load the final MP3, put the bhajan markers on it, upload it to Cloudflare R2 linked to the session's plan with those timestamps | Done |

Phases 7a-d, 7e (DAW parts), 8 (render, gate), 9 (export speed) and 10 (multi-core export, VST3) describe code that was
removed in phase 11; their sections below are history. Details for each finished phase are in section 5b. How the system
works today: [architecture.md](architecture.md).

## 0. Requirements traceability (what exists vs. what must change)

| # | Requirement | Status today | Action |
|---|---|---|---|
| R1 | Live stream + pro recording on one platform, simultaneously | Exists (shared engine; stems + MP3 stream) | Decouple into two state machines (Phase 3) |
| R2 | Live mix has EQ; user shapes raw input for the stream | Exists (per-channel HPF/LPF/3-band EQ/comp/de-esser + master EQ/limiter) | Unify DSP (Phase 2) |
| R3 | Recording = RAW only, never the live EQ/post mix | Stems are raw: `bp-dry-capture` taps routing pin gains *before* trim/EQ (studio.js:3085). **But** a post-mix master MP3 is also recorded and is **on by default** (`recordMasterMp3 !== false`, recorder.js:404) | Stems stay raw: 24-bit/48 kHz WAV, no browser AGC/NS/EC (already off). Replace the separate master MP3 encode with the **live stream copy** (R12) |
| R4 | CH1 & CH2 each get an independent signal from the interface | Bridge (WASAPI-exclusive/ASIO) delivers discrete pins; browser `getUserMedia` fallback can mono-sum on Windows | Require bridge for recording; add automatic **isolation check** (signal on pin A must not appear on pin B) + per-pin level meters before Arm (Phase 1) |
| R5 | Two separate processed channels on the stream; two separate tracks in recording | Exists | Keep; covered by golden tests |
| R6 | Post-stream DAW: edit, plugins, EQ, mastering | Exists (engine + FX rack + offline render + LUFS) | Refactor only |
| R7 | Export format/compression user chooses | WAV 16 (dither)/24, MP3 bitrates, sample rate | Add **FLAC** (lossless, ~50% smaller) and optionally Opus/AAC via WebCodecs `AudioEncoder` where supported; format presets |
| R8 | Per-bhajan timestamps added while editing | DAW markers (`submission_id`, title, singer, start) synced to studio via `LiveStudioBridge.setTimestamps`; ripple-cut shifts markers in UI code (daw-ui.js:6102) | Markers are added **during post-session editing** (primary path). Add: bhajan picker fed from that date's plan, start + optional end, drag/rename/delete, snap to playhead/silence gap, list panel to jump between bhajans, check for duplicate/missing bhajans. Marker shifting moves into the DAW engine for every edit (split/ripple/trim/paste). Live "Now Singing" times are only an optional starting point |
| R12 | Save the live-streamed audio (live EQ version, same format) on the laptop for review | A separate MP3 encode of the master is recorded (`recordMasterMp3`), not the actual stream bytes | Save the **exact bytes sent to listeners** (copy at `encoderWorker.onmessage` before `ws.send`, studio.js:~3376) to `.../live/stream.mp3` on the SSD. Same bitrate, bit-identical to what listeners heard. Crash-safe append; never uploaded. Opens in a "Stream Review" player and can be loaded into the DAW as a reference track for A/B |
| R13 | DAW upgraded to an FL Studio-style workflow, quality first | Audition-style multitrack | Phase 7 |
| R9 | One button → auto upload to R2, auto-link to the date's bhajan plan + timestamps | Render → `autoUploadAfter` simulates a click on `lsPublishR2Btn` → `uploadFileToR2AndPublish` → `/r2/publish` upserts `SessionAudio` by `session_date` + `SessionAudioTimestamp` | Replace DOM-click glue with a `publishSession({sessionDate, file, timestamps})` service call; session date taken from the recording's manifest (not "today"); resumable upload + server-side idempotent publish |
| R10 | Clean, high-quality audio | 48 kHz float graph, true-peak limiter, LUFS normalisation, TPDF dither | Add quality gates before publish: no clipping, TP ≤ −1 dBTP, LUFS within target, sample-aligned stems; show report |
| R11 | End-to-end automation | Pieces exist, joined by globals and DOM clicks | **"Finish Session" pipeline** (Phase 3b) |

### Storage & compute policy (hard rules)
- **Raw CH1/CH2 stems and DAW projects live on the local SSD only.** Nothing raw is ever uploaded or
  backed up to R2, automatically or manually. There's no option for it in the code.
- **No upload ever starts by itself.** The only path to R2 is the user pressing "Upload to Cloudflare" after
  rendering and previewing the final file.
- **Only the final rendered file** (after editing, in the user's chosen format) is uploaded to R2, plus its
  metadata (session date, title, timestamps) sent to the app DB through `/r2/publish`.
- **All audio computation runs on the laptop** (browser worklets/workers + local bridge). Railway only signs
  R2 URLs, stores DB rows, and forwards the already-encoded live MP3 bytes to listeners (no decoding or
  processing). Cloudflare only stores the final file: no Workers, no transforms.

Code that violates this today and must be removed or changed:
| Where | What it does | Change |
|---|---|---|
| studio.js:5182 → recorder.js:1410 `backupDryStemsToR2` | Uploads raw stems to R2 after recording | Delete function, its checkbox and call sites |
| studio.js:4960 `lsAutoUploadRefCheck` → `artifactRole: "live_ref"` | Auto-uploads the live post-mix MP3 to R2 and publishes it | Delete the upload. The stream copy stays on the SSD only (R12) |
| recorder.js:1314 `uploadAuxObjectToR2` (manifest JSON) | Uploads project manifest to R2 | Keep manifest on SSD; send only the metadata in the publish call |
| recorder.js:1075/1108/1234 → `/r2/upload-part` | Fallback that streams file bytes **through Railway** when direct presigned PUT fails | Remove proxy fallback; use presigned multipart parts straight to R2 (set bucket CORS for the app origin). Delete `r2UploadPart` route |
| daw-ui.js `autoUploadAfter` → clicks `lsPublishR2Btn` after render | Starts an upload without the user pressing the button | Delete; render ends at preview |
| `retryPendingUploads` queue (IndexedDB) | Retries queued uploads | Keep, but only allow `artifactRole: "final"` in the queue |

Server guard: `/r2/presign` and `/r2/upload-init` accept only keys under `sessions/<date>/final/` with audio
content types, and reject anything flagged `raw`, so a client bug can't upload stems.

### Using the laptop's full resources
- Offline render split across Web Workers: one per track (CH1, CH2), then master, encoder in its own worker.
  Long sessions are rendered in chunks so memory stays bounded.
- Local encoders in workers: MP3 (lamejs, or a WASM LAME for speed), FLAC (WASM libFLAC), Opus/AAC via
  WebCodecs `AudioEncoder` where the browser supports it. Linear-phase EQ and true-peak oversampling at full
  quality, since speed isn't capped.
- Bridge: high-priority capture thread, larger ring buffer, exclusive mode. Waveform pyramids built in a worker.
- Recording uses the SSD folder the user picked; show free space and estimated remaining time
  (24-bit/48 kHz stereo pair ≈ 0.5 GB/hour).

> Interface: no attachment arrived. Code comments mention a Behringer 2-in USB interface; on this PC the bridge
> only sees ASIO4ALL and Realtek ASIO. Plug in the interface and run
> `python scripts/local_asio_bridge.py --list` to confirm its pins before Phase 1 testing.

## 1. Current architecture (as found)

| Layer | File | Lines | Role |
|---|---|---|---|
| Live console (everything) | public/js/live-stream-studio.js | 6.2k | config, hardware/bridge client, live graph, meters, broadcast, recording workflow, vault, guards, DOM wiring |
| DAW UI + logic | public/js/live-stream-daw-ui.js | 6.5k | decode/peaks, playback graph, DAW recording, offline render/MP3 export, inspectors, DOM wiring |
| DAW model | public/js/live-stream-daw-engine.js | 1.5k | pure state: clips, tracks, FX slots, automation, undo/redo, manifest (good, testable) |
| DSP math | public/js/live-stream-dsp.js | 3.0k | offline EQ/comp/gate/de-esser/reverb/limiter/LUFS + stateful master (good, testable) |
| Worklets | public/js/live-stream-worklet.js | 0.8k | bp-pcm-capture (MP3 feed), bp-dry-capture (stems), bp-asio-ingest, bp-pro-dsp |
| Recorder / vault / R2 | public/js/live-stream-recorder.js | 1.7k | File System Access/OPFS WAV writing, vault listing, R2 multipart queue |
| Native bridge | scripts/local_asio_bridge.py | 2.6k | WASAPI-exclusive / ASIO COM / WinMM / sounddevice capture → ws://127.0.0.1:17940 |
| Server | controllers/liveStreamController.js (1.0k), services/liveStreamService.js (0.7k) | | start/stop, ingest WS (token), SSE, MP3 fan-out, presets, R2 presign/multipart, projects |

Signal path: Bridge (or getUserMedia) → splitter/pin gains → CH1/CH2 strip (native Biquads + optional
`bp-pro-dsp` worklet + native compressor) → reverb bus → master (5 native EQ bands + `bp-pro-dsp` + limiter)
→ `bp-pcm-capture` → encoder Worker → ingest WS → server → listeners. Stems tapped pre-FX by `bp-dry-capture`
→ postMessage → main thread → recorder → `createWritable()`.

## 2. Test results (2026-11-27)

- `npm test`: **175/175 pass**.
- `scripts/verify_audio_workstation.js`: all synthetic signals clean (no clipping/NaN, TP ≤ −6 dBTP).
- Bridge: compiles; `--list` enumerates ASIO4ALL + Realtek ASIO correctly.
- Gap: studio tests are ~240 `readFileSync(...).includes("...")` source-string checks
  (proAudioWorkstation, liveStreamDawPro, Milestone1–3). They verify text, not behaviour, and **will break on
  any refactor** even when behaviour is preserved. Real hardware/browser paths (recording, broadcast, R2) have
  no automated coverage.

## 2b. End-to-end test results (2026-11-28)

The real studio page in headless Chrome against an isolated copy of the server (own SQLite file, fake R2
keys answered locally, no push keys), driven like a user: log in, feed audio, record + go live, a separate
HTTP listener, stop, DAW edit, render, preview, upload, publish. Sources: a 90 s stereo test file
(CH1 = a CC0 voice recording, CH2 = a public-domain harmonium recording, 24-bit / 48 kHz), exact test
tones, the real USB interface through `scripts/local_asio_bridge.py`, and a stand-in bridge streaming
exact tones from a clock 62.5 ppm fast. The harness lives outside the repo (scratchpad).

**Verified working**

| Area | Result |
|---|---|
| Raw stems (65 s, test file) | Sample-for-sample identical to the source channels (after the 24-bit fix below); CH1/CH2 isolated (corr -0.001), sample-aligned (0 offset), 24-bit / 48 kHz WAV headers valid, 0 dropped frames / write errors; 30 s segments stitched correctly |
| Live stream | Separate listener received 2.63 MB byte-identical to `Live_Reference.mp3` on the SSD; relay `live` throughout; 2739 valid 320 kbps frames |
| DAW | Stems load, live console strips import, markers, WAV 24 + MP3 192 renders (-14.1 LUFS, -1.3 dBTP), preview plays, `final-master.*` + `daw-project.json` saved on the SSD |
| Upload / publish | Only `final-master.mp3` goes to R2 (one presigned PUT); SHA-256 matches the file; SessionAudio + timestamps written, linked to the plan |
| Crash | Browser killed at 75.9 s: relaunch offers the session, 60.1 s recovered sample-exact (the open 30 s segment is lost by design) |
| Next-day edit | Session recorded on 11-27, reopened on 11-28, recovered from the vault: published to 11-27 and linked to that day's plan |
| Bridge, stand-in (150 s) | THD+N -110 dB median in 0.1 s windows (-130 dB in 25 ms), pitch steady to 15 ppm within any second, crosstalk -84 dB, no gaps |
| Bridge, real interface (180 s, record + live) | "USB Audio CODEC", WASAPI exclusive, 2 ch @ 48 kHz, CH1 = in 1, CH2 = in 2; 0 xruns / dropped frames / underruns; clock tracker settled in ~30 s, then ratio within -15..+9 ppm; stems gap-free, inputs independent (noise-floor corr -0.06, -91 dBFS = 16-bit codec floor); live copy 181 s valid |

**Found and fixed**

1. *Upload to Cloudflare was blocked.* The global fetch wrapper (`script.js`) added `X-CSRF-Token` to every
   write, including the presigned PUT to R2: the R2 CORS policy rejects the header (and the token leaked to
   a third party). Now same-origin only. Test: `csrfFetchSameOrigin`.
2. *DAW markers were not linked to the plan.* Typed titles were saved with `submission_id = null`. Publish now
   matches them to that date's plan (exact, accent-insensitive, unique prefix; singer and order decide repeats),
   fills singer and deity from the plan, and no longer trusts ids from another date. The DAW's Add Marker
   suggests the next unmarked plan bhajan and links it. The publish notice reports how many linked. Test:
   `studioPublishPlanLink`.
3. *Editing on a later day published to the wrong date.* Opening a recording in the DAW (or recovering it from
   the vault) now adopts the recording's own date: plan, timestamps, R2 key and publish follow it.
4. *Crash recovery ignored the chosen SSD folder.* Listing, loading and rebuilding looked only in the OPFS vault;
   now the chosen folder first, then the vault, and the recovery banner refreshes after the folder permission
   is restored. Test: `studioRecorderCrashSafety` (folder case).
5. *24-bit stems lost 1 LSB above half scale.* Positive samples were scaled by 2^23-1; now one 2^23 scale for both
   signs, the exact inverse of reading 24-bit PCM, so stems keep the interface's samples. Test: `wav24RoundTrip`.
6. *Bridge ingest flutter.* The PI loop reacted to delivery jitter: ratio swings of up to 1500 ppm within a
   second (THD+N -27 dB in 1 s windows). Replaced by a Kalman clock tracker (bridge-protocol.md). Test:
   `studioDriftCompensator` (realistic jitter case).
7. *PWA install overlay could cover the console mid-session.* Suppressed on `/admin/live-stream`.
8. Studio project record now stores the published title and checksum; "Load date bhajans" no longer overwrites
   the structured R2 key with an unstructured one.

**Open (recommendations, not changed)**

- ~~Bridge-mode stems recorded after the ingest resampler~~: done in 6b, the bridge records them bit-exact.
- The interface's Windows shared-mode format is mono: browser-direct capture gets one channel. Use the bridge,
  or set Sound Control Panel > Recording > USB Audio CODEC > Advanced to 2 channels, 48000 Hz.
- "Auto-save copy to Downloads" now only applies when the bridge is not running (browser vault); Chrome then
  blocks all but the first file unless "multiple downloads" is allowed.
- The live chain had no loudness target: added in Phase 7 (default -16 LUFS, section 5b).
- Browser-recorded stems (no bridge) can lose up to the last 30 s in a crash (one open segment); bridge stems
  lose at most about 1 s and survive a browser crash entirely.
- One of four bridge-stems end-to-end runs stalled in the DAW render with no error; the three re-runs (with
  WebSocket tracing) and a separate render from the same session all completed. Likely the test harness's
  request interception; not confirmed.

## 2c. Bit-exact bridge stems and the default recordings folder (2026-11-28)

User decisions: bit-exact stems in bridge mode (design may change if better), and a default folder on the SSD
when none is chosen.

- **Design**: the bridge (already required for two independent channels, see 2b) records the stems itself from
  the capture callback, after routing and before anything else touches them, into a crash-safe WAV it fsyncs
  every second. The browser no longer resamples the stems; it reads them back for the DAW. The bridge also
  serves a visible recordings folder (`E:\BhajanPlanner` by default since 2026-11-28, never OneDrive) to the studio as
  File System Access-style handles over a storage channel, so the recorder, vault and DAW code paths are
  unchanged and need no prompt. The folder button opens a native folder dialog on the laptop. Only localhost
  pages, or sites approved once on the laptop, may connect (the bridge can hear the interface and read the
  recordings). Protocol 3; documented in [bridge-protocol.md](bridge-protocol.md#storage-and-bit-exact-stems-protocol-3).
- **Results** (real page, real bridge):
  - Test source, 42 s record + live: both stems sample-for-sample identical to the source, aligned; project,
    stream copy, DAW render and final master all in the same session folder; publish linked.
  - Browser killed 8 s into a recording: the bridge kept recording; the reopened page adopted it; the stems
    cover the whole 19.1 s, bit-exact.
  - Real USB interface, 60 s: 0 of 2.9 million samples per stem off the 16-bit grid (96% before), no gaps,
    inputs independent, manifest `bitExact: true`.
- **Also**: the live-path clock tracker got a robust update (innovation clamp, realistic noise and prior) after
  a 690 ppm start-up excursion on the real interface; start-up excursions in the stall model fall from ~500 to
  ~200 ppm, steady state unchanged. Tests: `tests/python/test_bridge_storage.py`, `test_bridge_origin.py`,
  `test_bridge_server.py` (real server + WebSocket), `tests/studioBridgeStorage.test.js` (studio code against
  the real bridge), drift compensator start-up case.
- **Disk space**: this laptop had 7.5 GB free; a 3-hour session needs about 4 GB. The studio warns below 4 GB
  and the bridge refuses to start recording below 512 MB.

## 3. Problems found (priority order)

**P0 — data loss / correctness**
1. **Recordings are not crash-safe.** Each stem uses one `FileSystemWritableFileStream` opened at start and
   closed at stop (recorder.js:477-487, 696-703). Chrome writes to a `.crswap` swap file and only commits on
   `close()`. A tab crash, browser kill or power loss during a 2-hour bhajan loses **all** stems and master.
   `repairWavFileIfNeeded` cannot help because the file never lands.
2. **Stem PCM goes through the main thread.** Worklet → `postMessage` → main thread → recorder. Heavy canvas/
   UI work or GC stalls delay writes; ScriptProcessor fallback (studio.js:3092) runs on the main thread entirely.
   The redesigned (heavier) UI will make this worse.
3. **Three DSP implementations of the same strip**: native WebAudio nodes (live), `bp-pro-dsp` worklet (live),
   `live-stream-dsp.js` (DAW/offline). Biquad math is duplicated (`computeRbjBiquad` in worklet vs
   `computeBiquadCoeffs` in dsp.js). Live sound ≠ DAW render for the same settings.
4. **Inconsistent strip order**: vocal = HPF→LPF→EQlow→EQmid→proDSP→de-esser→EQhigh→comp;
   instruments = …EQmid→EQhigh→proDSP→comp (studio.js:2874-2959). Native comp stays in the chain and is
   neutralised by parameters, not bypassed structurally — easy to double-compress after a param bug.

**P1 — maintainability**
5. God files: `initAudioEngine` ≈ 800 lines, `wireStudioEvents` ≈ 735, `stopRecordingWorkflow` ≈ 470,
   DAW `wireDawEvents`+context menu ≈ 1.1k. Logic and DOM are interleaved; ~90 mutable module-level `let`s.
   The UI redesign cannot proceed safely on this.
6. Duplicated helpers across studio.js and daw-ui.js (`colorWithAlpha`, `getStudioPalette`,
   `prepareHiDpiCanvas`, `formatPanLabel`, dB/gain conversions).
7. Config schema is implicit (`normalizeStudioConfig`); live presets, DAW track FX and project manifests use
   different shapes (`importLiveMixerSettingsIntoTracks` is a translation layer).
8. Broadcast and recording lifecycles share engine globals; no explicit state machines (idle/arming/recording/
   finalizing/uploading vs offline/connecting/live/reconnecting/stopping).
9. Bridge protocol (hello JSON, `BPAS`/`BPMC` binary packets, commands) is defined only implicitly in two
   languages; no version field check.
10. Controller holds ~500 lines of R2 multipart logic that belongs in a service.

**P2 — hygiene**
11. `setInterval(updateResourceStrip, 2500)` never cleared; verify `releaseAudioEngine` disconnects all nodes,
    worklets, workers, sockets.
12. Stale header in studio.js says "Ch1 Instruments / Ch2 Vocals"; everything else is CH1 Vocals / CH2 Instruments.
13. `scripts/__pycache__/*.pyc` is tracked in git.
14. `docs/architecture.md` is empty.

## 4. Implementation plan

Work on a branch off `develop` **after committing or stashing the current UI WIP** (5 modified files).
Each phase ends with `npm test` green and a manual hardware smoke test (checklist in §5).

### Phase 0 — Safety net (do first)
- Commit/stash UI WIP; branch `refactor/studio-core`.
- Add behavioural tests for pure modules (dsp, daw-engine, wav-utils, recorder with fake OPFS via
  `setTestOpfsRoot`) and Python `unittest` for `route_channels_frame`, `pack_bpas_packet`, `pack_bpmc_packet`.
- **Golden-audio tests**: render fixed config through dsp.js and the worklet processor (run in Node by stubbing
  `AudioWorkletProcessor`/`registerProcessor`); assert output matches within −90 dB.
- Replace source-string tests with behaviour tests module by module as each is extracted (keep the old ones
  until the replacement exists; delete only then).

### Phase 1 — Crash-safe, off-main-thread recording (P0 #1, #2)
- New `live-stream-capture-worker.js` (dedicated Worker) owning all stem/master file writes.
- Transfer a `MessagePort` from main thread to both the worklet and the worker so PCM flows
  worklet → worker directly (main thread out of the audio path).
- Storage strategy:
  - OPFS vault: `createSyncAccessHandle()` in the worker — writes in place, `flush()` every ~2 s.
  - User-picked SSD folder: write **rolling segments** (e.g. 60 s WAV parts, each closed on rotation) plus a
    `session.json` journal; on stop, stitch into final WAV (or keep parts + concat on export). A crash loses at
    most one segment.
  - Rewrite RIFF/data sizes on each flush/segment close so partial files stay valid.
- Record the shared sample-frame clock start in the journal so CH1, CH2 and master stay sample-aligned
  (write BWF `bext` time reference).
- Remove the ScriptProcessor fallback, or keep it only behind a warning (no AudioWorklet = unsupported).
- **Raw stems (R3):** CH1/CH2 raw WAV stems in `.../raw/`. Remove the second master MP3 encoder
  (`recordMasterMp3`/`pushMasterPcm`).
- **Stream copy (R12):** while live, the capture worker appends every encoded MP3 chunk that goes to the
  ingest socket into `.../live/stream.mp3` (MP3 frames are self-contained, so a crash loses at most the last
  flush). Written even if the socket drops, so the copy has no gaps from network loss. Manifest records the
  bitrate and the stream start offset against the stem frame clock (to align it in the DAW).
- **Isolation check (R4):** before Arm, run a 3 s check per pin (level, DC, clipping, cross-correlation between
  CH1/CH2). Block recording if channels are identical (mono-summed) or the browser fallback is in use.
- Recovery: on load, detect unfinished journals → offer to finalize (extend existing vault recovery banner).

### Phase 2 — One DSP model, one implementation (P0 #3, #4, P1 #7)
- Define `studio-schema.js`: `ChannelStrip {trim, hpf, lpf, eq[], gate, deesser, comp, fader, pan, mute, solo,
  sends}`, `MasterBus {eq[], glue, limiter, ceiling, lufsTarget}`, `Routing`, `Session`. Versioned, with
  migrations from current `normalizeStudioConfig` output and existing presets/manifests in the DB.
- Shared math file `live-stream-dsp-core.js` (pure, no DOM): biquad coeffs, comp/gate curves, K-weighting,
  true-peak. Load it with `audioWorklet.addModule()` before the worklet (modules share the global scope), and
  `require`/import it in dsp.js and Node tests.
- Live strip = one `bp-pro-dsp` worklet per channel + one for master implementing the schema exactly; the
  native-node chain stays only as a fallback, with structural bypass (disconnect), not zeroed params.
- Same order for both channels: trim → HPF/LPF → gate → EQ → de-esser (vocal only) → comp → fader → pan.
- DAW uses the same schema per track → `importLiveMixerSettingsIntoTracks` becomes a copy.
- Golden tests from Phase 0 prove live == offline.

### Phase 3 — Split the monoliths into logic modules (P1 #5, #6, #8)
Keep the `window.LiveStudio*` IIFE pattern (no bundler needed) or switch to `<script type="module">`; pick
one and apply it to all files. Target modules, each ≤ ~600 lines, no DOM access except `ui/*`:

```
studio/core/store.js          observable state + events (single source of truth for UI)
studio/core/schema.js         (Phase 2)
studio/hardware/bridge-client.js   ws to 17940, hello/packets, reconnect, device list, pin detect
studio/hardware/devices.js    getUserMedia/setSinkId, channel probing, routing matrix, swap
studio/engine/live-graph.js   build/teardown graph from store state (from initAudioEngine/applyConfigToGraph)
studio/engine/meters.js       peak/RMS/LUFS/GR telemetry → store (no canvas)
studio/broadcast/broadcast.js state machine + encoder worker + ingest socket with backoff
studio/record/recording.js    state machine; drives capture worker (Phase 1)
studio/record/vault.js, r2-upload.js   (from recorder.js)
studio/guards.js              unload/history guards
daw/decode.js, daw/peaks.js, daw/playback.js, daw/render-export.js, daw/daw-recording.js
shared/format.js, shared/canvas.js   deduplicated helpers
ui/*                          current DOM wiring, thin, binds to store (replaced later by new UI)
```
- Broadcast and recording become independent state machines that both consume the master/stem taps, so
  "broadcast + record simultaneously" is a composition, not shared globals.
- Convert `wireStudioEvents` into a declarative binding table (`{selector, event, action}`) → actions on store.
- Clear all timers/RAFs/listeners in a single `dispose()`; leak test: start/stop engine 20× in a test page.

### Phase 3b — "Finish Session" end-to-end pipeline (R7–R11)
One orchestrator (`studio/pipeline/finish-session.js`), every step resumable from the session journal:
1. **End stream** → finalize raw stems → verify (SHA-256, duration match, sample alignment).
2. Raw stems + journal stay in the SSD session folder (`<root>/<date>/<session>/raw/ch1.wav`, `ch2.wav`).
   No upload.
3. **Open the DAW** automatically with both stems as two tracks; live console strip settings imported as the
   starting mix; that date's bhajan plan loaded into the marker picker; the stream copy available as a muted
   reference track.
4. User edits, **adds the bhajan markers** (M key / button at playhead → pick bhajan from the plan), masters.
   Markers follow all edits (engine-level).
5. **Render** in the chosen format preset (WAV 24/16, FLAC, MP3 128–320, Opus/AAC if supported) → quality gate
   → file saved to the SSD (`.../final/`).
5a. **Preview**: the rendered file loads into a player with the markers shown, so the user hears the final
   output. Nothing is uploaded automatically. Remove `autoUploadAfter` (daw-ui.js, the code that clicks
   `lsPublishR2Btn` after render). Re-rendering replaces the preview file.
6. **Upload to Cloudflare** (one button, enabled only after a render exists, pressed by the user after
   preview), then everything below is automatic: the rendered file is also saved to the SSD (`.../final/`), then a resumable
   multipart upload goes **directly** to R2 via presigned URLs → `/r2/publish` upserts `SessionAudio` for the
   manifest's `session_date`, replaces `SessionAudioTimestamp` rows from markers (`submission_id` links each
   to the plan entry) → listeners notified. Idempotent: re-publishing replaces, never duplicates.
7. Save the DAW project (`StudioProject`) so the session can be re-edited and re-published later.
Tests: an end-to-end test with fake stems + fake R2 asserting the DB rows (SessionAudio + timestamps linked to
the plan) after one `finishSession()` call.

### Phase 7 — FL Studio-style DAW (engine + workflow; visuals come with the UI redesign)
Match FL's **workflow and tool set**, built with an original look. Don't use FL's names, graphics or plugin
names: the workflow can be copied, the trade dress and branding can't.

**Workflow model to adopt (engine changes in `live-stream-daw-engine.js`)**
- **Playlist**: clips placed freely on any lane. CH1/CH2 stay the two primary audio tracks; extra lanes are
  allowed for bounces, the stream reference and automation clips.
- **Mixer with inserts**: separate from playlist lanes. Each lane routes to an insert; each insert has 10 FX
  slots, a fader, pan, stereo separation, phase invert and a mix-level knob per slot; sends between inserts
  and to the master; sidechain routing (e.g. vocal ducks instruments). Routing is validated as a DAG.
- **Automation clips**: automation as timeline objects that can be linked to any plugin or mixer parameter
  (replaces the per-track lanes; old manifests are migrated).
- **Plugin windows** with per-plugin presets, A/B compare, randomise off, undo per change; **plugin delay
  compensation** across inserts.
- **Audio editor** (destructive, per clip, like FL's sample editor): normalise, fade shapes, reverse,
  declick, spectral noise reduction, time-stretch/pitch with formant preservation, loop/cut at zero crossings.
- **Browser**: the SSD session vault, presets and rendered files in one tree, with drag to playlist.
- Not adopted (MIDI/beat-making, not relevant to live bhajan recordings): channel rack step sequencer,
  piano roll, patterns. Can be added later if loops or virtual instruments are wanted.

**Best-quality tools (all run on the laptop)**
| Need | Choice | Why |
|---|---|---|
| Built-in plugins (EQ, comp, gate, de-esser, limiter, reverb, delay, saturation) | Rewrite the DSP core in **Faust** or **Rust → WASM** (64-bit internal, oversampled nonlinear stages); the same binary runs in AudioWorklet (preview) and Workers (render) | Preview = render, bit for bit; native-like speed and precision |
| Pro third-party plugins (FabFilter, iZotope, Waves, etc.) | **VST3 host in the local bridge** using Spotify's `pedalboard` (JUCE-based Python library: loads VST3, shows the plugin's own window, renders offline and in real time) | The only way to reach studio-grade plugins from this stack. Note: pedalboard is GPLv3, fine for local use; check the licence before distributing the bridge |
| Time-stretch / pitch | Rubber Band (WASM; GPL or commercial licence) or SoundTouch (LGPL) | Industry-standard stretch quality |
| Noise reduction / declick | Spectral gating in WASM worker (the method behind the `noisereduce` library) + click detection | Removes hall hiss and fan noise without speech-only models |
| Loudness / true peak | Keep the current BS.1770 code; verify against **libebur128** in tests | Measurement must match broadcast tools |
| Encoders | WASM LAME (MP3), libFLAC (FLAC), WebCodecs Opus/AAC | Full quality, local, multi-core |

**Live loudness target (added 2026-11-28, user decision)**
- The live stream gets a loudness target like the archive's: a slow, gated loudness follower on the live
  master (BS.1770 momentary / short-term), a gain ride with attack and release in seconds so it never pumps,
  and the existing true-peak limiter as the ceiling. Default target -16 LUFS (streaming speech/music), user
  adjustable; a live LUFS meter with the target line on the console.
- Never applied to the raw stems (they stay bit-exact); the stream copy records what listeners heard.
- Tests: the follower converges to the target within ±1 LU on the E2E fixtures and holds quiet passages
  without lifting the noise floor (gate); golden-hash coverage like the other strip DSP.

Delivery order: 7a engine model (mixer inserts, sends, PDC, automation clips, manifest migration) →
7b WASM DSP core + golden tests vs current dsp.js, including the live loudness target → 7c audio editor tools
→ 7d VST3 host via bridge → 7e UI (with the redesign).

**Decision (2026-11-27): VST3 hosting is in scope (7d), as an optional add-on.**
- Built-in WASM plugins remain the default and cover everything on their own; VST3 adds flexibility on top.
- Bridge checks for `pedalboard` at start-up. If it's missing, the DAW offers a one-click
  `pip install pedalboard`; VST3 features stay hidden until it's installed. Nothing else depends on it.
- Bridge scans the standard VST3 folder (`C:\Program Files\Common Files\VST3`) and lists plugins in the
  DAW browser. Any insert slot can hold a built-in or a VST3 plugin.
- Each VST3 slot stores its plugin ID and full state (preset chunk) in the project, so a session reopens
  exactly. A missing plugin is shown as "offline" and bypassed, never silently dropped.
- Preview: tracks with VST3 slots are processed in the bridge and streamed back to the DAW (same ws path as
  ASIO ingest, reversed) with latency reported for PDC. Render: the bridge renders those tracks offline at
  full quality and returns the stems to the browser for mastering/encoding.
- Free, high-quality VST3s to start with (no cost): TDR Nova (dynamic EQ), Valhalla Supermassive (reverb),
  LSP Plugins (open source: EQ, compressors, limiter, gate), Airwindows (MIT: console, saturation,
  mastering tools), Voxengo SPAN (spectrum analyser).

### Phase 8 — Finish Session: from Stop to Published in one flow (Phase 3b, R7-R12)
Started 2026-11-28. Phase 3b above was never built as one piece. Parts of it came with other phases: the
render ends at a preview, upload only happens on the button, an edit publishes under the recording's own
date, markers link to the plan. Phase 8 finishes it without waiting for the UI redesign: the logic goes into
tested modules, with small hooks in today's screens.

1. **Session journal** (`session-journal.json` in the session folder): what has happened to the session. That
   covers the stems verified, the console settings used, the project saved, the render (format, size, SHA-256,
   loudness, quality result), an upload in progress (upload id, finished parts) and the publish (audio id,
   timestamps). The recordings list shows each session's state, and reopening a session carries on from it.
2. **Verified stems on Stop**: both stems hashed (SHA-256; the bridge hashes its own files), the same number
   of frames (sample-aligned), format and bit-exact flag recorded, and checked again when the session is
   opened later, so a stem changed or damaged since recording is reported. The session's live console
   settings are saved with it, so the DAW starts from the mix that was broadcast, even days later.
3. **The DAW opens ready to edit**: the stems; the saved DAW project if there is one, otherwise the session's
   console strips. Markers come from the project, else the live "Now singing" times, else suggestions: bhajan
   starts found from the gaps in the instruments channel and given that date's plan in order, each with an
   end time, marked "suggested" until confirmed. The live stream copy is lined up with the stems
   automatically, so the edit can be compared with what listeners heard at the same point (A/B).
4. **More export formats**, written into the session folder while they render: FLAC 16/24-bit (lossless,
   about half the size of WAV; its own encoder, every frame decoded again and compared, MD5 in the file), and
   AAC-LC in .m4a (128-192 kbps) and Opus (96-192 kbps) through the browser's built-in encoders (WebCodecs),
   next to WAV and MP3. On this laptop Chrome offers Opus and AAC-LC up to 192 kbps, but no FLAC encoder.
5. **Quality gate before upload, measured on what listeners will hear** (lossy files are decoded again while
   they are encoded):
   - loudness within 1 LU of the target, and the decoded true peak under the ceiling (lossy encoders add
     overshoot);
   - no clipped samples, no dropouts (digital silence inside the programme), and the length matches the
     timeline;
   - stems verified, and markers complete (each plan bhajan once, in order, inside the audio).

   A failing check asks before uploading and suggests the fix (for example, a lower ceiling for a lossy
   format).
6. **An upload that survives a dropped connection**: the checksum is computed in pieces (no whole-file copy in
   memory) and four parts upload at once. Progress is kept in the journal, so a network drop or a page reload
   continues with the parts already sent. Nothing large is copied into the browser's storage on C:, since the
   file is already in the session folder.
7. **Publish** through the existing server path, including the markers' end times; then the journal and the
   DAW project are updated. Publishing again replaces the earlier version.
8. **Tests**: unit tests per module; a pipeline test with fake stems, a fake R2 and the real server routes,
   asserting the DB rows after one run; and a browser end-to-end run on the laptop (record, stop, DAW, render
   each format, gate, upload interrupted and resumed, published and linked to the plan).

Not in Phase 8: the new UI (7e), a real VST3 plugin (waits for pedalboard), a faster reverb.

### Phase 9 — Long sessions: faster exports, half the memory
Started 2026-11-28, after Phase 8 was committed. Bhajan sessions run two to three hours. The bottlenecks were
measured on this laptop first (Node, 60 s of audio, realtime factors):

| Stage | Realtime | Note |
|---|---|---|
| Live-import mix chain (console strips + reverb + master strip) | 9.5x | 2 h: about 12.6 min |
| Reverb (2 convolvers) | 14.9x | about 55% of the chain; the convolver's 256-tap direct head is about 70% of a convolver |
| Console dynamics, vocal / master | 74x / 58x | true-peak detection indexes its ring with `%` 96 times a sample |
| 44.1 kHz conversion, per channel | 17x | a 44.1 kHz export of 2 h adds about 14 min |
| Limiter + loudness meter (export pass 2) | 76x | |
| MP3 (LAME, in its worker) | 32x | runs alongside the render |

Memory is the other limit: two hours of stems decode to 2.8 GB of float32, and this laptop has 1-3 GB free
while other programs are open.

1. **Reverb**: a stereo convolver (both channels in one complex FFT), half-spectrum products, a shorter
   direct head with one more FFT level; the same result to rounding, still with no latency. Target 45x or
   better. *Result: 15x -> 34x. The target was not reached: what is left is mostly FFT butterflies (about
   3 ns each in JavaScript), so more speed has to come from more cores (section 5e, Open).*
2. **Console dynamics**: the true-peak detector's ring read without `%`, and other changes that keep
   every result bit-identical (the golden hashes in `studioDspParity` must not change). *Result: master
   strip 57x -> 62x, vocal strip unchanged (75x); golden hashes unchanged.*
3. **44.1 kHz conversion**: a precomputed polyphase kernel that gives exactly the same samples. *Result:
   17x -> 530x per channel; the samples equal the former formula's to rounding (within 2e-6), because each
   phase's fraction is now exact.*
4. **Stems at half the memory**: stems on the 16-bit grid (this laptop's USB codec is 16-bit; the bridge
   stores its samples bit-exact in 24-bit files) are held as 16-bit integers. Renders stay bit-identical
   (k / 32768 is exact). Other stems stay float32. *Result: 110 MB instead of 220 MB per 20-minute stem; the
   browser export is bit-identical to the same session with float32 stems.*
5. **Measured in the browser** before and after: export time and memory for a 20-minute session; the
   export compared sample by sample with the same session exported by the Phase 8 code (run from a
   temporary git worktree of `31aa3df`). *Result: section 5e.*

### Phase 10 — The bridge on its own, the export on several cores, VST3 on whole sessions
Asked for (2026-11-28): finish everything left in this plan, VST3 included, before the UI redesign; and the
bridge should not need starting by hand: "one button start asio bridge".

1. **The bridge starts itself.** A web page cannot start a program, so the bridge stays a program on the
   laptop (it needs the USB interface and the SSD; never Railway, by the compute rule). A one-time setup per
   Windows user, with no administrator rights (`scripts/setup-bridge-launcher.cmd`):
   - registers the link `bhajan-bridge://start`. The studio's **Start bridge** button opens it, Chrome asks
     once, and the launcher starts the bridge hidden;
   - adds Start-menu entries (start, stop, restart, log folder) and, if chosen, starts the bridge at sign-in.
   - The launcher (`scripts/bridge_launcher.pyw`, logic in `bp_bridge/launcher.py`) starts one bridge only,
     logs to `%LOCALAPPDATA%\BhajanPlanner\logs`, and stops it by asking it. The bridge refuses while it
     records, and only local programs may ask.
   - The bridge opens the audio interface only while the studio is connected or a recording runs, and
     releases it 20 s after the studio leaves. A bridge running all day does not take the interface (WASAPI
     exclusive mode) from other programs.
2. **The export on several cores.** A track's chain (clips, volume / pan, its effect rack) runs in a worker,
   block for block on the same clock as the mix, and the mix takes those blocks in place of computing them.
   The master is therefore bit-identical to the serial render. A long rack can be split across two workers
   (a pipeline). Workers read the stems from the SSD themselves, so no stem is copied in memory.
3. **VST3 on whole sessions.** The export streams each VST3 slot through the bridge in pieces, in step with
   the mix, instead of holding the slot's full-length input and output in memory. `pedalboard` is installed
   (2026-11-28).
4. **A two-hour session** end to end: open, preview, export, memory.

### Phase 4 — Bridge cleanup (P1 #9)
- Split `local_asio_bridge.py` into a package: `protocol.py` (packets, hello, commands, `PROTOCOL_VERSION`),
  `backends/{wasapi_exclusive,asio_com,winmm,sounddevice}.py`, `routing.py`, `server.py`, `cli.py`.
- Write `docs/bridge-protocol.md`; JS client rejects/warns on version mismatch.
- Add telemetry fields: xruns/dropped blocks, clock drift vs 48 kHz, buffer depth → shown later in UI.
- Untrack `__pycache__`, add to `.gitignore`.

### Phase 5 — Server
- Move R2 presign/multipart/publish from the controller into `services/r2UploadService.js`; controller only
  validates and calls the service.
- Validate key prefixes (`sessions/<date>/final/` only), part counts and content length on presign;
  rate-limit upload endpoints. Remove the `/r2/upload-part` byte proxy (see storage policy).
- Ingest WS: keep token auth; add heartbeat/idle timeout and a "source lost" SSE event for listeners.

### Phase 6 — Docs & cleanup (P2)
- Fill `docs/architecture.md` (diagram from §1, schema, protocol, state machines).
- Fix stale channel comment; remove dead code found during extraction.

## 5. Manual verification checklist (per phase)
1. Bridge `--list`, connect, select interface, ASIO and WASAPI paths.
2. CH1/CH2 isolated signal (tone in one input only → only that meter moves); swap works.
3. Record 10 min CH1+CH2+master; kill the tab mid-way → recovery yields valid WAVs (Phase 1+).
4. Stems sample-aligned (null test vs master with DSP bypassed).
5. Go live + record simultaneously 30 min; listener hears stream; no dropouts; files intact.
6. DAW: open recording, edit, mix, export WAV/MP3; LUFS within ±0.5 of target.
7. R2 upload + publish; resume after network drop.

## 5b. Status (2026-11-27, branch `refactor/studio-core`)

**Phase 0: done (partial safety net).**
- `tests/studioRecorderCrashSafety.test.js`: crash → recovery, normal stitch, stream copy, upload guard,
  direct-only multipart upload (fake FS that commits only on `close()`, like Chromium).
- `tests/python/test_bridge_routing.py` (+ `tests/bridgePython.test.js` runs it from `npm test`, skips
  without Python): CH1/CH2 routing, swap, multi-pin, single-input, BPAS/BPMC packet layout.
- Old source-string tests that asserted removed behaviour were updated to assert the new rules.
- Still to do: golden-audio parity tests (live worklet vs dsp.js), moved to the start of Phase 2.

**Phase 1: done, except moving capture off the main thread.**
- Crash-safe stems: 30 s committed segments in `<stem>.parts/`, stitched on stop; leftovers rebuilt on
  vault list/load (skips the session currently being written).
- Raw only: the second master MP3 encoder (`recordMasterMp3`/`pushMasterPcm`) and its checkbox are removed.
- Live stream copy: exact broadcast MP3 bytes → `Live_Reference.mp3` in the session folder (SSD only);
  stems recorded during the stream join the same session folder. Replaces the in-RAM "fallback copy".
- Channel isolation: already implemented (`LiveStreamSoundcheck`, corr > 0.97 = mono duplicate). Gap fixed:
  the gate no longer skips when the soundcheck session is missing.
- Removed every automatic / raw upload: `backupDryStemsToR2`, live-ref auto-upload, manifest upload,
  `/r2/upload-part` byte proxy (route + controller), DAW "Render & Upload" auto-click. Publish accepts only
  a DAW-rendered file (or a picked mastered file) and the server refuses non-final keys/roles.
- DAW render now loads into a preview player (`lsDawRenderPreviewAudio`); upload is a separate button press.
- Deferred to Phase 3: worklet → Worker direct PCM path. The recorder's synchronous stats API is used
  across the UI, so moving it belongs with the store refactor. Today's path is queued, not lossy.

**Required one-time setup: R2 bucket CORS.** Uploads no longer fall back to the server, so the bucket
must accept direct PUTs from the app (Cloudflare dashboard → R2 → bucket → Settings → CORS policy):
```json
[
  {
    "AllowedOrigins": ["https://<your-app-domain>", "http://localhost:5000"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["content-type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

**Phase 2: done (one DSP model, one implementation).**

One implementation:
- Strip dynamics (gate, de-esser, compressor, true-peak limiter) live in
  `LiveStreamDsp.createStripDynamicsProcessor`. The shared core is `live-stream-dsp.js` itself: the studio
  and the DAW add it to the AudioWorklet scope before `live-stream-worklet.js`, and the `bp-pro-dsp`
  worklet is a thin wrapper. The worklet's duplicate biquad, K-weighting and true-peak tables are gone.
- `processStripDynamicsOffline` renders the same algorithm offline; golden hashes prove the live output
  is bit-identical to the original worklet (`tests/studioDspParity.test.js`).

Live graph:
- Both channels: Trim -> HPF/LPF -> 3-band EQ -> dynamics -> fader (vocal high shelf moved before
  dynamics). Native de-esser/compressor/limiter are only a fallback when AudioWorklet is unavailable,
  never in series with it (removes a hidden ~6 ms DynamicsCompressor look-ahead per channel).
- Master glue compressor moved into the master strip processor (same settings); slightly different
  character (RMS soft-knee, 60 Hz sidechain HPF).
- Console settings -> processor parameters go through one mapping (`mapLiveChannelToStrip`,
  `mapLiveMasterToStrip`), used by the live graph and the DAW import.

DAW:
- New plugins `console_eq` (live filters, Web Audio formulas: HPF/LPF Q in dB, S = 1 shelves) and
  `console_dynamics` (shared strip processor), supported in offline render, the chunked master processor
  and the preview node chain; limiter look-ahead is reported for delay compensation.
- Preview, render and input-monitor contexts load the strip worklet; export fails loudly if the master's
  Console Dynamics can't load.
- "Import live mixer" brings in the exact strips plus fader, pan, polarity, trim and master gain. A
  DAW-imported vocal strip renders bit-identical to the live strip (`tests/studioConsoleStrip.test.js`).
- Retired the "Studio Mastering FX Bus" checkbox and `buildChannelAndMasterDsp`: on by default, it ran a
  second native copy of the live chain on top of every track's FX (double EQ/compression).

Stored formats (`public/js/live-stream-schema.js`, shared by browser and server):
- Console settings v2: versioned, validated (non-finite -> default, generous safety clamps, routing
  specs checked), migration from unversioned configs (swap flag -> explicit routing). Valid settings pass
  through unchanged (built-in presets verified field by field).
- Presets: validated and size-limited on save (32 KB), upgraded on read (DB rows and built-ins).
- DAW project v3: older files (unversioned / "2.0") upgrade on load; FX racks are repaired (bad params ->
  plugin defaults, unknown plugins dropped and reported); files from a newer app version are refused
  with a clear message instead of being partially loaded. Applied in the DAW engine and on the server
  (StudioProject save and read).
- The DAW project now saves as `daw-project.json`. It used to overwrite the recorder's `project.json`
  (raw-recording manifest with verification and bhajan timestamps); older overwritten sessions recover
  their timestamps from the DAW markers.

Remaining approximation (Phase 7): the live hall reverb is a shared send bus; the DAW imports it as a
per-track reverb on CH1 until the Phase 7 mixer adds real sends.

**Phase 3: done (logic out of the UI files).** Flat `live-stream-*.js` files (same convention as the existing
modules) instead of the `studio/*/` folders sketched above. Every new module is DOM-free unless noted,
loads in the browser and in Node, and has its own tests:

| Module | What moved there | Tests |
|---|---|---|
| `live-stream-graph.js` | Live graph construction, `applyConfigToGraph`, routing maths, reverb impulse, teardown | `studioLiveGraph` (mock AudioContext records every connection: channel order, no native comp in series with the worklet, raw tap before trim, broadcast tap, settings via shared mapping, solo, bridge routing, teardown) |
| `live-stream-broadcast.js` | Broadcast state machine: start, ingest socket, reconnect with exponential backoff (1 s .. 15 s), telemetry, stop ordering, SSD stream copy feed | `studioBroadcast` (fake socket / worker / fetch / clock) |
| `live-stream-bridge-protocol.js` | BPAS / BPMC packet parsing with length checks, JSON frames, command builder | `studioBridgeProtocol` (incl. packets packed by the Python bridge) |
| `live-stream-store.js` | Observable studio state (broadcast, recording, engine, config) exposed as `LiveStudioBridge.store` for the new UI; lifecycle with one `dispose()` | `studioStore` |
| `live-stream-meters.js` | Peak/RMS, meter scaling, gain-reduction scaling, short-term LUFS | `studioMeters` |
| `live-stream-ui-kit.js` (UI) | Helpers duplicated in studio + DAW (colour, HiDPI canvas, pan label, palette reader) | via the UI tests |
| `live-stream-daw-media.js` | WAV fallback decoder, peaks, waveform pyramid, chunk concat | `studioDawMedia` |
| `live-stream-export.js` | MP3 export through the LAME worker (worker always terminated, also on error) | `studioExport` |
| `live-stream-r2-upload.js` | Cloudflare publishing split from the recorder (recorder = SSD only); recorder re-exports the same API | existing upload tests |

Bugs found and fixed while extracting:
- Ending a broadcast while recording called `stopRecordingWorkflow` out of scope (ReferenceError): the
  raw recording was never stopped automatically and the end-of-stream handling was skipped. Same scoping
  problem silently skipped the knob refresh when settings were loaded. Both pre-existed (also in
  `a5f2877`). New test `studioNoUndefinedRefs` runs ESLint `no-undef` over every studio script, so this
  class of bug can't come back.
- Bridge BPAS packets were read without a length check (a truncated / mono packet threw in the handler).
- Stop now waits for the encoder's `flushed` message (was a fixed 180 ms), so the last MP3 frames reach
  listeners and the SSD copy; a failed encoder start now also stops the server stream it had started.
- DAW MP3 export never terminated the encoder worker when encoding failed.

Test sources: `tests/helpers/studioSources.js` reads each UI file together with its extracted modules, so the
older source-contract tests survive code moves.

Not done, on purpose:
- Capture worker (raw PCM worklet -> Worker): the main-thread path is lossless (messages queue; ~384 KB/s
  for both raw stems, so even a 30 s UI stall is ~11 MB). Revisit if the redesigned UI shows main-thread
  pressure while recording.
- Declarative event table for `wireStudioEvents` and splitting the remaining DOM code: `live-stream-studio.js`
  (~5.2k lines) and `live-stream-daw-ui.js` (~6.4k) are now mostly UI (rendering, DOM wiring, device
  pickers) that the UI redesign replaces; it binds to the modules and the store instead.
- Bridge connection client (probe, passive monitor, device lists) is still in the studio file; it moves
  with Phase 4, which changes the same code (protocol version handshake).

**Phase 4: done (bridge).** Protocol reference: [docs/bridge-protocol.md](bridge-protocol.md).

Audio-quality fix found here (most important of this phase):
- Bridge audio entered the browser through a ring buffer with no jitter buffer and no clock-drift
  handling: playback started on the first packet, so any WebSocket delay inserted 128 samples of silence
  (a click in the raw stems), and the interface / AudioContext clock difference slowly ran the buffer dry
  or grew it to 2 s and then dropped audio. Raw stems are recorded after this point, so they were affected.
- New `LiveStreamDsp.createDriftCompensator` (shared by the `bp-asio-ingest` worklet and the tests):
  64 ms target fill, PI-controlled resampling ratio (max +/-1000 ppm) on a smoothed fill level, 64-tap
  Kaiser windowed-sinc interpolation (error < -100 dB to 20 kHz, exact at whole samples), stall recovery
  with a 50 % deeper buffer. Simulations: +/-100..300 ppm drift with bursty delivery for 2 minutes -> no
  underruns, no overflows, click-free output (`tests/studioDriftCompensator.test.js`).
- The ingest's health (`asio-telemetry`) was posted but never read; it now reaches the dropout counter,
  the store (`ingest`) and a one-line warning if the buffer had to grow.

Bridge:
- `scripts/bp_bridge/` package for the pure parts: `protocol.py` (packets, `PROTOCOL_VERSION = 2`,
  capabilities), `routing.py`, `telemetry.py` (capture-rate meter). Capture backends and the server stay
  in `local_asio_bridge.py`, unchanged: they need hardware to test, and ASIO workers re-launch that file
  by path. Verified: `--list` output byte-identical before/after (exercises the ASIO probe subprocess);
  a `symtable` test proves every global the bridge references exists; the real server was run end to end
  (hello with version fields, ping -> pong with stats, levels with stats).
- Hello carries `protocolVersion`, `bridgeVersion`, `capabilities` (legacy `"protocol": "BPAS-v1"` kept);
  `input-levels` and `pong` carry capture stats (drops, queue depth, frames, measured interface clock).

Studio:
- Version handshake (`checkBridgeVersion`): one warning per bridge version for an older bridge (update the
  script) or a newer one (reload the page). JS / Python version constants are checked against each other.
- One bridge address (`bridgeUrl`) and one tested message router for the probe and monitor sockets; bridge
  info and capture stats published on `LiveStudioBridge.store` (`bridge`, `bridgeStats`).

Not done, on purpose: the capture socket's text handler stays in the studio file (it feeds soundcheck and
device state directly); its binary path already uses the validated parser.

**Phase 5: done (server).**

Cloudflare R2 (`services/r2UploadService.js`; the controller only maps HTTP to it, 1048 -> 638 lines):
- Publish logic (SessionAudio upsert, idempotent retry, bhajan timestamps linked to the plan, revision
  history, activity log, devotee notification) moved verbatim; existing publish tests pass unchanged.
- New validation: keys must live under `recordings/` (the app's existing scheme; before, any object in the
  bucket could be overwritten), part numbers 1..10000, upload-id format, completed parts ascending with
  ETags, `audio_url` must be http(s), at most 500 timestamps and 8 GB per publish.
- Dedicated rate limits keyed by admin session: presign 3000 / 15 min (a 2-hour 24-bit WAV is ~250 parts)
  and exempt from the general write limit (the stale `upload-part` exemption is gone); init / complete /
  abort / publish 120 / 15 min.
- Removed the remaining server-side byte upload helpers (`putSingleObject`, `uploadMultipartPart`): audio
  never passes through the server.

Live relay (`services/liveStreamService.js`):
- Heartbeat: the relay pings the broadcaster every 15 s and terminates a connection that stopped
  answering (a laptop network drop usually closes nothing), which starts the existing 25 s reconnect grace
  instead of leaving listeners hanging for minutes.
- Stall watchdog: connected but no audio for 5 s -> `sourceState: "stalled"`. The public status now has
  `sourceState` (offline / waiting / live / stalled), pushed to listeners over the existing status events;
  the redesigned listener UI can show "reconnecting" / "waiting for audio".
- Studio: a window superseded by another studio window (close code 4001) now stands down instead of
  reconnecting, which used to make two open studio tabs knock each other off the stream.

Tests: `tests/studioServerPhase5.test.js` (validation, rate limits, real relay with a broadcaster that goes
silent and one whose network dies) and the superseded-window case in `tests/studioBroadcast.test.js`.

**Phase 6: done (docs + cleanup).**
- `docs/architecture.md`: ground rules, component map, browser modules and load order, live signal path,
  SSD layout and crash safety, DAW + publishing flow, broadcast / relay, stored formats and versions, test
  map, operating notes. README gains a Live Studio section linking the docs.
- Dead code found with ESLint `no-unused-vars` across every studio script and removed: studio
  `dbToLinearGain`, `rampParam`, `gainArrayForRoute` wrappers and `publishProjectManifest` (assigned, never
  read since Phase 1); DAW `hexToRgba`. An export scan found no other dead functions: remaining unused
  exports are used inside their modules. `DawEngine.nudgeMarker` is unused but kept as the marker-nudge
  operation for the redesigned marker editing.
- Earlier phases already removed: raw-stem / live-ref / manifest uploads and the byte proxy (1), the
  hidden studio FX bus (2), the old ingest ring buffer (4), server byte-upload helpers (5).

**Phase 7a-d: done (2026-11-28). Engine, DSP and tools; the interface (7e) comes with the UI redesign.**

*What you hear is what you render.* Preview, export and freeze now run through one renderer
(`live-stream-mix-engine.js`) built on one set of effect processors (`live-stream-fx-core.js`). Before,
preview used Web Audio nodes and export used a mix of an offline graph, pre-rendered tracks and post
passes, so the two could differ. The Web Audio graph is kept only as a fallback (shuttle speeds other than
1x, or a project the engine refuses) and can be forced with `localStorage.bpDawClassicEngine = "1"`.
`LiveStudioDaw.getEngineStatus()` says which one is playing and which rendered last.

- **7a Mixer model** (`live-stream-mixer.js`, project format 4): buses, output routing (bus, master or
  nowhere), pre/post-fader sends, sidechain into compressors and gates, a post-fader strip (fader dB, pan,
  stereo separation), ten effect slots per channel, automation clips on any strip, send or effect parameter
  (linear with tension, hold, smooth), mute/solo including solo on a bus. Routing is checked for loops and
  bad destinations before it is accepted. Plugin delay compensation lines up every path, including the key
  signal of a sidechained effect in the middle of a rack. The old per-track automation lanes still work and
  an automation clip on the same target wins. Format 3 projects open unchanged (migration adds empty
  `buses` and `automationClips`); undo/redo covers the mixer.
- **7b DSP core** (`live-stream-fx-core.js`): every effect as a stateful block processor that keeps its
  state between blocks, takes parameter changes without a reset (automation, live knob moves), reports its
  latency and, for the compressor and gate, accepts an external key. With constant settings each one is
  bit-identical to the existing offline function it replaces. New: FFT-partitioned zero-latency convolver
  (the reverb went from 0.1x to about 15x realtime), a causal look-ahead true-peak limiter, an optional
  4x-oversampled saturation (`hq`), and the loudness leveler. The mix bus is 64-bit.
- **Live loudness target**: the leveler sits on the live master between the EQ and the glue
  compressor / limiter (`bp-loudness-leveler` worklet). Gated BS.1770 follower, 3 s window, at most
  +1.5 dB/s up and 4 dB/s down, +/-12 dB range, default -16 LUFS, on by default; button and target select
  (-14 / -16 / -18 / -20) next to the limiter button, showing the gain it is applying. Raw stems are tapped
  before it and stay bit-exact. Also available in the DAW as the "Loudness Leveler" effect.
- **7c Audio editor tools** (`live-stream-audio-editor.js`): gain, normalise (peak / loudness), fades
  (5 shapes), reverse, invert, DC removal, declick, spectral noise reduction (noise print from a selection
  or automatic), time-stretch (WSOLA) and pitch shift, zero-crossing cut points, silence detection (the
  gaps between bhajans) and trim, and "apply to selection only". Pure functions: they never modify their
  input or touch files.
- **7d VST3 host** (`scripts/bp_bridge/vst3_host.py`, `vst3_worker.py`, `live-stream-vst3.js`): the
  bridge loads VST3 plugins through `pedalboard`, each in its own worker process, so a plugin that crashes
  or hangs cannot disturb the bridge or a recording. Only `.vst3` files inside the standard VST3 folders,
  or folders added on the laptop through a native dialog, can be loaded. A `vst3` rack slot stores the
  plugin path and its full state. Before a preview or export the DAW renders what reaches each VST3 slot,
  streams it through the plugin and feeds the result back into the mix at that point; everything after the
  slot stays live. The plugin's own window opens on the laptop (`vst3-editor`). A slot that cannot be
  rendered is bypassed and named; an export asks before leaving it out.

Decisions that differ from the plan above, and why:
- **The DSP core stays in JavaScript instead of Faust / Rust compiled to WASM.** Measured first: every
  stage already ran 15x to several thousand times faster than realtime in JS; the one slow stage (the
  convolution reverb) was an algorithm problem, fixed by partitioned FFT convolution. A full two-track mix
  with typical chains renders at over 3x realtime in the test suite on this laptop (about 10 s for a 67 s
  session in the browser, mastering included). WASM would add a toolchain (none is installed, and C: has
  only a few GB free) for no audible gain. The processor interface is small enough that a WASM version can
  replace individual processors later.
- **VST3 slots are pre-rendered, not streamed in real time.** A round trip to the bridge per audio block
  cannot be done from the browser's audio thread. The cost: after changing something upstream of a VST3
  slot, the next Play re-renders that slot first; and the pre-rendered audio is held in memory, so use
  VST3 on a bhajan-sized project rather than a whole three-hour session.
- **Time-stretch is WSOLA**, not Rubber Band (GPL / commercial, WASM build needed). Good on voice and solo
  instruments; no formant preservation yet.

Verified:
- 298 Node tests and 44 Python tests pass. New suites: `studioFxCore` (bit-identical ports, block-size
  independence, convolver, limiter, HQ saturation, sidechain, leveler), `studioMixer` (routing rules,
  migration, delay compensation, automation, sums, pan laws, fades, freeze, tap/prefix, live edits, speed),
  `studioAudioEditor`, `studioVst3`, `studioLiveGraph` (leveler position and settings),
  `tests/python/test_bridge_vst3.py` (discovery, allowed paths, frame protocol, latency flush, crash and
  timeout isolation, and audio through a real worker process when pedalboard is installed).
- End to end in Chrome on the laptop (file fixtures): preview plays through the mix engine with no
  underruns, export uses it (final master -14.0 LUFS, -1.3 dBTP), publish works; live loudness target
  raised a -27 LUFS programme by 11 dB (stream copy -17.1 LUFS including the ramp-up).

Not verified / open:
- **No real VST3 plugin was loaded**: none is installed on this laptop and `pedalboard` is not installed in
  the bridge's Python. The worker was tested end to end with pedalboard's built-in reverb standing in.
  To use VST3: `pip install pedalboard`, restart the bridge, install a plugin.
- The DAW has no controls yet for buses, sends, sidechain, the post strip, automation clips, the editor
  tools or VST3 (7e). They are reachable from code and saved in projects; the existing screens keep working.
- Preview is rendered on the page's main thread 0.3 s ahead; a knob move is heard after about that long.
  Moving the renderer to a worker belongs with the UI work.
- Found on the way: the test suite left a temporary database behind on every run (2.4 GB in the temp
  folder by now, which filled C:). `tests/setup.js` now closes and removes it and sweeps old ones.

## 5c. Testing pass after Phase 7a-d (2026-11-28)

Asked for: test everything that section 5b listed as not verified, and make the E: drive ("Personal",
97 GB free; C: had 2.7 GB) the default place for sessions.

**Default folder.** `storage.default_root()` now prefers `E:\BhajanPlanner` when E: is a fixed local disk
(`PREFERRED_DEFAULT_ROOTS`), else `Music/BhajanPlanner` as before; `--recordings-dir`,
`BP_RECORDINGS_DIR` and a folder chosen in the studio still win. Verified: a bridge started with no
folder and a fresh config announced `E:\BhajanPlanner`; the studio showed "E:\BhajanPlanner · 102.3 GB
free"; bridge recordings landed in `E:\BhajanPlanner\Recordings\<date>\<uid>` bit-exact (each test
removed its own session afterwards).

**Phase 7 in the real page** (bridge test source, Chrome). `LiveStudioDaw.edit(fn)` was added: the way
scripts (and later the mixer UI) change the project. Built a project with two buses (reverb, group
compressor), pre and post sends, a sidechain compressor keyed from the vocals, post-fader pan / stereo
separation, a master fader, and automation clips on a fader and a reverb's wet level. Preview ran on the
mix engine with no underruns and picked up an edit while playing. Saved: the disk and DB copies are format
4 and identical to the live project. Reloaded the page, reopened the session, loaded the project: identical.
**The export after the reload matched the same project rendered by the mix engine in Node sample for
sample** (1,078,496 frames, 0 LSB difference), with the streamed export and with the whole-buffer one.
A VST3 slot with no plugin host: preview says it is bypassed; export asks, Cancel stops it, OK renders
without it. The editor tools all ran in Chrome on the decoded stems (10 s of audio: 3-145 ms per tool;
noise reduction took 10.1 dB off the test noise with a 12 dB setting).

Bugs found and fixed:
- **A reloaded project rendered silence.** Loading a saved project after a page reload decoded the stems
  under a new source id while the saved clips kept the old one; the export completed without an error but
  was silent. `bindProjectSources()` now points every source the project uses at the loaded audio of the
  same kind and length, and says so when audio is missing.
- **The live input was starved by work on the page.** Bridge audio passed through the page's main thread on
  its way to the input worklet, so a DAW export or preview during a live session (or a background tab)
  caused audible gaps: 9-10 underruns during one short export, the buffer growing to 250 ms. The socket now
  lives in a worker (`live-stream-bridge-socket-worker.js`) that hands audio straight to the worklet. With
  the page blocked on purpose for 0.4 / 1.5 / 3 s: 0 underruns and the buffer stayed at 64 ms (old path:
  3 underruns, 216 ms). Through a whole DAW session (preview, two exports): 0 underruns.
- **Long sessions did not fit in memory.** A bridge-folder file was copied whole into the browser to read
  its 44-byte header (two gigabytes for a two-hour session, kept in Chrome's blob storage on C:); decoding
  made two more copies; the export held the mix plus up to five full-length copies (about 9-10 GB at two
  hours); `analyzeLoudnessFull` used `Math.max(...list)`, which overflows the stack at about three hours.
  Now: stems are `LazyBridgeFile`s read on demand and decoded in slices straight into the AudioBuffer; the
  export is `live-stream-master-stream.js`: rendered in 4-second pieces (streaming loudness meter, true-peak
  limiter and sinc resampler that give the one-shot functions' samples exactly), twice for a loudness target,
  with pass 1's mix kept in a temporary file in the session folder so pass 2 does not render again; a WAV
  master is written into the session folder as it is made; the loudness analysis uses a loop.
  Measured on a 20-minute session: opened in 6 s, previewed at the start and at 18:03 with no underruns,
  exported to MP3 at -14 LUFS in 146 s; Chrome used 1.4 GB at most, and the export added almost nothing to
  the decoded stems (23 MB per stereo minute). Two hours therefore needs about 2.8 GB for the stems plus
  about 1 GB for the page (before: an estimated 9-10 GB). The cache made exports 1.4-1.8x faster (a 67 s
  session with the live console's effects: 32 s -> 18-22 s).
- Multipart upload (every master over 8 MB, i.e. any session longer than about six minutes) was tested end to
  end for the first time: 2 parts, completed by the server (the test server's R2 calls went to a local fake).

Not verified / open:
- **No real VST3 plugin**: installing `pedalboard` into the bridge's Python was refused by the session's
  permission check, so it was not installed; that needs the user's go-ahead (`C:\Python313\python.exe -m pip
  install pedalboard`). Dragonfly Reverb (GPL, free) is a suitable test plugin.
- **A two-hour session was not run**: with the IDE and other programs open this laptop had only 1-3 GB of
  free commit memory (15.8 GB RAM, the page file on the full C:), so the 20-minute run is the measurement and
  two hours is extrapolated. Close other programs for long DAW sessions; a larger page file on E: would help.
- **Export speed is set by the effects**: the convolution reverb runs at about 7x realtime and the master
  dynamics at about 30x, so a two-hour session with the live console's effects takes roughly 30 minutes to
  export (20-minute session with the default master rack: 146 s). A faster stereo convolver is the next step.
- VST3 slots and frozen tracks are still held as whole-length audio in memory (use them on parts of a long
  session).

Tests: Node 308 pass (new: `studioMasterStream` - meter, limiter, resampler, streamed vs whole export
including the trim re-run and the cache, MP3 pacing, slice decoding, lazy bridge files), Python 49 OK
(1 skipped: real pedalboard). Browser: Phase 7 page test (streamed and whole-buffer export), main workflow
(record, markers, WAV + MP3 export, publish), busy-page live input test, 8- and 20-minute sessions.

## 5d. Phase 8: Finish Session (2026-11-28)

Asked for: "start the next phase". The plan had no Phase 8; the only phase without UI work that had never
been built was 3b, "Finish Session", so Phase 8 is that (section 4, *Phase 8*). How it works:
[architecture.md](architecture.md), "DAW and publishing".

**What changed for the user**
- **Stop**: both stems are checked: the format, the same number of frames, and a SHA-256 of their PCM. In
  bridge mode they are compared with the fingerprint the bridge took while writing; a new `hash` operation
  (capability `hash`, protocol still 3) hashes the files where they lie. The session's console settings and
  `session-journal.json` are saved in the session folder.
- **Opening a session in the DAW**:
  - The stems are checked again against the journal.
  - The saved project is restored, or the mix starts from the session's own console settings.
  - With no markers, bhajan markers are suggested from the gaps in the instruments channel and given that
    date's plan in order, with end times. They stay "suggested" until **Confirm Mrk** (new, next to
    + Mrk).
  - The live stream copy is lined up with the stems, and **B** plays it in place of the edit (A/B).
  - A render already in the folder is offered to Upload again, which is how an upload continues after a
    reload.
- **New export formats**: FLAC 16/24 (own codec, every frame decoded again while encoding, and the file
  read back from the SSD and its MD5 checked), AAC 128-192 kbps (.m4a) and Opus 96-192 kbps (WebCodecs).
  Every format is written into the session folder as it renders, and choosing one shows the expected size.
- **Quality checks before upload**, judged on the decoded file. A failed check makes Upload ask first and
  names the fix.
- **Upload**:
  - The checksum is computed in pieces, by the bridge for files in its folder.
  - Four parts go up at a time, and every finished part is recorded, so an upload continues after a dropped
    connection or a reload with the parts already sent. One that R2 no longer has starts once more, and one
    already uploaded whose publish failed is only published.
  - The retry queue reopens the file from the session folder instead of copying it into the browser on C:.
  - Markers are published with end times.
  - The recordings banner shows each session's state.

**Bugs found by the tests and fixed**
- *A stereo test file recorded a silent CH2* when the laptop's default input is a mono device (the USB codec
  in Windows shared mode). The page's device probe finished after the test-file engine had started and
  replaced its channel list and routing. This bug was there before Phase 8.
- *A marker inside a ripple cut was deleted*, losing that bhajan's timestamp and plan link when the talk
  before it was cut. It now moves to the cut point unless the whole bhajan was inside the cut (the
  Milestone 2 test is updated with the reason).
- *MP3 export would have failed*: the new sinks looked up the export module under the wrong global name.
  A new static test caught it before any browser run. A failed AAC encoder-delay probe was also cached
  for the page's lifetime; it is now retried.
- *AAC was slow*: a 77 s session took 67 s to export, because 3,610 frames of ~500 bytes were each a
  separate write through the bridge. Writes are now gathered into 1 MB blocks, and every format renders
  that session in 12-15 s.
- *Upload progress could be lost on a reload*: it was written on a 1 s timer. Each finished part is now
  written as soon as the previous write is done.
- *Reopening a session*:
  - the notice offering the earlier render was overwritten;
  - the offer copied the render whole into the browser (it is now read on demand);
  - the stream copy was not found when the broadcast ended after the recording stopped.

**Verified**
- **Node: 382 tests pass** (the new suites are in architecture.md, "Tests"), plus **Python: 50 OK**
  (1 skipped: pedalboard).
- **FLAC codec, checked against libFLAC 1.4.2** (Audacity's `FLAC.dll`, driven from scratch scripts;
  nothing installed):
  - Our files decode bit-exact in libFLAC (38 configurations plus 80 fuzz files), and libFLAC's files
    (levels 0, 5 and 8, 32 LPC orders, 8 channels) decode exactly in ours.
  - Size equals `flac -5` (0.9999 on the tanpura WAVs).
  - Speed: encoding at about 150x realtime (67-109x with every frame verified), decoding at 150-235x.
- **Ogg / M4A writers and SHA-256**: 21 tests. SHA-256 runs at about 200 MB/s. In Chrome, Ogg Opus and M4A
  give the exact length at zero offset; Chrome honours the M4A edit list, and its AAC encoder adds no delay
  on this laptop.
- **Pipeline test** (`studioFinishSessionPipeline`, real server code, a test DB, a fake bucket): stems,
  render, gate, an upload cut off and then continued, and the publish. R2 holds exactly the file, and
  SessionAudio and the timestamps (with end times) link to the plan.
- **Browser run B** (voice + harmonium with gaps between three "bhajans", the studio's file source,
  Record + Live):
  - 3 markers suggested and linked to the plan in order, spaced 29 s like the fixture (the first at 0, as
    the recording began 2.5 s before it).
  - The stream copy lined up at -0.22 s with confidence 1.0.
  - The Opus and FLAC renders pass the gate (the FLAC read back: all 4,339,680 samples match).
- **Browser run A** (the real bridge with its test source, Record + Live, 75 s):
  - The bridge's fingerprints equal SHA-256 of the files on disk (computed separately in Node); the journal
    shows the stems ok, aligned and bit-exact. The console strips were imported.
  - A/B: the stream copy plays at the right moment while the preview is muted, and switching back works.
  - Every format decoded by Chrome on its own: FLAC 24 is identical to the WAV 24 render (0 of 3.7 million
    frames differ); FLAC 16 differs only by its dither (-79.7 dB); AAC and Opus have the exact length at
    zero offset; MP3 is 1105 samples late, which is LAME's delay (MP3 has no gapless header here). All six
    gates pass.
  - Upload of the FLAC master (3 parts) to a fake R2 on this machine, which received the real bytes:
    - part 2's first attempt was cut off and retried; the page was reloaded after parts 1 and 3;
    - the banner then said "Upload stopped at 2 of 3 parts", and the reopened session offered the render;
    - Upload sent only part 2 on the same upload (no second upload-init);
    - the three parts R2 received assemble to exactly the file on the SSD;
    - the publish wrote SessionAudio for the FLAC key with the timestamp linked to the plan.

**Open / limits**
- After a reload the upload continues when Upload is pressed again. Nothing uploads by itself (the rule).
- Opus and AAC need WebCodecs (Chrome has both). AAC tops out at 192 kbps on this laptop, and some Apple
  devices do not play Opus.
- Markers are found from the gaps in the instruments. A bhajan that starts with voice alone gets its marker
  where the instruments come in. Markers are titled and moved with the existing prompts until the UI
  redesign.
- The stream copy is lined up using its first 2-3 minutes. A broadcast started much earlier than the
  recording is not lined up, and A/B then says the alignment is uncertain.
- The new UI (7e) and a real VST3 plugin (pedalboard) are still open.

## 5e. Phase 9: long sessions (2026-11-28)

Asked for: "commit it all and start the next phase". Phase 9 is section 4, *Phase 9*: the export stages
that dominate a two-to-three-hour session, and the memory its stems take. How it works:
[architecture.md](architecture.md) (`fx-core`, `wav-utils`, `daw-media`, "DAW and publishing").

**What changed for the user**
- **Exports are 27% faster.** A 20-minute session (two 24-bit stems, the session's own console chain with
  reverb, FLAC 24-bit) exports in 128 s instead of 174 s, so two hours take about 13 minutes instead of
  17½. A 44.1 kHz export no longer adds about 14 minutes per two hours: the conversion runs at 530x
  realtime instead of 17x, about half a minute.
- **Stems take half the memory.** Stems from a 16-bit interface (this laptop's USB codec) are held as 16-bit
  integers, so two hours of both stems need 1.4 GB instead of 2.8 GB. Stems with 24-bit content stay float32.
- **The sound is the same.** The Phase 9 master of that session differs from the Phase 8 master in 17 of
  115.4 million samples, each by 1 LSB of 24 bits (-207 dBFS): rounding in the reverb. With the stems
  forced to float32 the Phase 9 master is bit-identical.

**Measured in Chrome.** The same 20-minute session, made the same way for every run, through the real
bridge. Each run reopened it from the vault banner, previewed at the start and at 18:03, exported to
FLAC 24 and published to a fake R2. The Phase 8 code ran from a temporary git worktree of `31aa3df`.

| | Phase 8 | Phase 9 | Phase 9, stems forced to float32 |
|---|---|---|---|
| Stems in the DAW | float32, 220 MB each | int16, 110 MB each | float32, 220 MB each |
| Open: stems decoded / session ready | 3.7 s / 4.3 s | 3.2 s / 3.8 s | 3.3 s / 3.9 s |
| Export, total | 174 s (178 s in a first run) | 128 s | 128 s |
| of which pass 1 (mix + loudness) | 135 s | 93 s | 90 s |
| Chrome's private memory, peak at open / while exporting | 1.41 / 1.62 GB | 1.09 / 0.96 GB | 1.43 / 1.56 GB |
| Master | identical in both Phase 8 runs | 17 samples 1 LSB from Phase 8 | bit-identical to Phase 9 |

The preview had no underruns at the start or near the end in any run. The two Phase 8 runs gave
identical masters, which shows the comparison is deterministic.

**Measured in Node.** 30 s of audio, realtime factors, the best of two alternating runs; the laptop's other
programs move these by about 5%.

| Stage | Phase 8 | Phase 9 |
|---|---|---|
| Reverb, live default (stereo) | 15.2x | 33.7x |
| Console dynamics, vocal / master | 75x / 57x | 75x / 62x |
| The live-import chain in the mix engine (both tracks and the master) | 9.7x | 15.3x |
| 44.1 kHz conversion, per channel | 17x | 532x |
| Limiter + loudness meter (export pass 2) | 67x | 68x |

**How** (details in section 4, *Phase 9*)
- **The reverb's convolver.**
  - Both channels go through one complex FFT, and the products cover half the spectrum.
  - It has a 64-tap direct head (was 256), then FFT levels of 64 to 16384 samples.
  - The spectra stay in bit-reversed order, so no transform needs a permutation pass, and the bins are
    visited in memory order.
  - The FFT's loops were reordered for the cache: a 65536-point transform took 11.3 ms and now takes
    2.3 ms.
- **The console limiter.** Its true-peak ring is doubled, so it is read without `%` (bit-identical).
- **The 44.1 kHz converter.** It computes each phase's 32 weights once (147 phases for 48 -> 44.1 kHz).
  The one-shot and streaming converters share them; other ratios (the pitch shift) keep the per-sample
  path.
- **`CompactPcm`.** It holds a stem on the 16-bit grid as integers.
  - The decoder switches a stem to float32 at its first sample off the grid, converting what it had
    already read.
  - The mix engine, waveforms, markers, alignment and normalize read the integers with their scale.

**Verified**
- **Node: 387 tests pass** with the stylesheet as committed. New: `studioCompactStems`,
  `studioPerformance`, and the stereo convolver checked against direct convolution in `studioFxCore`. The
  golden hashes in `studioDspParity` are unchanged.
- The browser runs above.

**Open / limits**
- **More speed needs more cores.** An export uses about two of this laptop's 16 threads (the mix and the
  encoder). The next step is to render pass 1's tracks in parallel workers. The reverb (about 34x) and the
  console dynamics (60-75x) now set the pace.
- Stems with 24-bit content (from a 24-bit interface) stay float32.
- **Two hours were not run.** From the 20-minute run, about 1.4 GB for the stems plus about 0.8 GB for the
  page. During these runs the laptop had 3-5 GB of free commit memory with the IDE open.
- **One marker difference.** In one of the five runs, the 5-second recording's suggested marker was not
  there after the reload, so the reopened session suggested one from the stems (the designed fallback).
  The harness rewrites the stems seconds after Stop, which a real session never does. Markers do not
  change the audio.

## 5f. Phase 10: the bridge on its own, the export on several cores, VST3 on whole sessions (2026-11-28)

Asked for: "commit it all" (Phase 9 is `e6e7f0e`), then "complete whatever is left including vst3", and
"automation for the asio bridge ... one button start asio bridge ... is it possible? if yes how? where should
be the script and where is the bridge supposed to run?". Phase 10 is section 4, *Phase 10*. How it works:
[architecture.md](architecture.md) ("Operating notes", "DAW and publishing").

**The bridge: where it runs and how it starts**
- **Where it runs.** On the studio laptop, as before. It needs the USB interface and the recordings drive, and
  the compute rule keeps audio processing off Railway and Cloudflare. A web page cannot start a program, so
  the studio opens a link that Windows hands to a small launcher.
- **Where the scripts are.** In the project:
  - `scripts/setup-bridge-launcher.cmd`: the one-time setup (double-click);
  - `scripts/bridge_launcher.pyw`: the launcher, which runs without a window;
  - `scripts/bp_bridge/launcher.py`: its logic.
- **What the setup touches.** Only the current Windows user, with no administrator rights:
  - the `bhajan-bridge:` link, in `HKEY_CURRENT_USER\Software\Classes`;
  - Start menu > Bhajan Planner (start, stop, restart, status, logs);
  - if chosen, a start at sign-in (`HKCU\...\CurrentVersion\Run`).
  `setup-bridge-launcher.cmd uninstall` removes all of it.
- **Start bridge.** A new button next to Refresh, shown while no bridge answers:
  1. It opens `bhajan-bridge://start`.
  2. Chrome asks once whether to open the Bhajan Planner audio bridge ("Always allow" remembers it).
  3. The launcher starts the bridge hidden, unless one already runs.
  4. The studio finds it within seconds.
- **Safety.**
  - A link can only start the bridge. Any site can open such a link, so links never stop or configure
    anything, and nothing from the link reaches a command line.
  - Stop asks the bridge to stop. The bridge accepts that only from a program on the laptop (no Origin
    header), and refuses while it records or renders a plugin.
- **The interface opens on demand.** The bridge opens it while the studio is connected or a recording runs,
  and releases it 20 s after the studio leaves. Before, it took the interface in exclusive mode as soon as it
  started. A bridge started at sign-in now sits idle, and wakes 10 times a second instead of 250.
- **Logs** go to `%LOCALAPPDATA%\BhajanPlanner\logs` (the last ten runs).

**The export on several cores**
- **How.** Each track whose stems are files goes to a Web Worker. The worker renders the track's clips,
  volume / pan and rack block by block on the mix's own clock, and reads the stems page by page from the SSD
  (no copy in memory). A heavy rack is split in two, so the reverb gets a worker of its own, and the page
  keeps the buses, the master, the meter and the cache.
- **Speed.** On the 20-minute session of section 5e:

  | | Phase 8 | Phase 9 | Phase 10 (4 cores) |
  |---|---|---|---|
  | Export | 174 s | 128 s | **80.5 s** |
  | Pass 1 (mix + loudness) | 135 s | 93 s | 41 s |

- **Same master.** The master is bit-identical to Phase 9's one-core master (0 of 115.4 million samples
  differ).
- **Memory.** Chrome's peak while exporting was 1.32 GB, against 0.96 GB on one core: that's the workers'
  own heaps. The stems are not copied.
- **Fallback.** A worker that fails makes the export start again on one core.

**VST3 on whole sessions**
- **Export.** The export streams each VST3 slot through the bridge a second at a time, in step with the mix.
  It uses the same chunks, flush and wet / dry mix as the pre-render, so the file is the same sample for
  sample. Every plugin is loaded once before the export, and one that does not load is left out only if the
  user agrees.
- **Preview.** The preview renders a long session in 10-minute windows from where Play was pressed, and
  stops at the window's end; Play goes on from there.
- **In the browser.** Tested with the real bridge's plugin host and pedalboard's Reverb standing in for a
  plugin, on a 12-minute session:
  - The preview sounded after 33 s at the start (a 10-minute window through the plugin) and after 4 s near
    the end.
  - The streamed export (82 s, instruments in a worker) and the whole-buffer export with the plugin
    pre-rendered (88 s) are identical: 0 of 34.6 million samples differ.
- **Found on the way.** A test that gives the bridge its own APPDATA must point `PYTHONUSERBASE` at the real
  one. pedalboard lives in Python's per-user folder, which Python finds through APPDATA. The launcher does not
  change APPDATA.

**Two hours end to end** (the same harness as the 20-minute runs, 2 × 0.99 GB of 24-bit stems through the
real bridge):
- **Open.** The session opened in 24 s (stems decoded in 21 s) and holds them as 16-bit integers
  (2 × 659 MB).
- **Preview.** It played at the start and at 1:47:58 with no underruns.
- **Export.** FLAC 24 in **7 min 37 s** on 4 cores: pass 1 took 4 min 16 s, pass 2 and the check of the
  file 3 min 20 s. That is about 12.8 minutes at Phase 9's one-core rate and about 17.5 at Phase 8's. The
  file is 1.44 GB and the quality checks passed.
- **Memory.** Chrome peaked at 2.26 GB when opening and 2.34 GB while exporting (the page's own process
  1.75 GB). Free commit memory stayed at 2.4 GB or more.
- **Publish not completed.** The test's own guard stopped the run during the publish to the test's fake R2:
  free commit memory fell to 1.09 GB (the guard stops at 1.2 GB). The test intercepts every upload request
  to check it. Chrome as a whole grew by 1.46 GB in that step, but the page's own process by 0.22 GB, so the
  test's interception is the likely cause, not the app. A real upload streams its parts from the SSD (byte
  for byte in Phase 8). The two-hour upload was not run to the end here.

**Verified**
- **Node: 396 tests**, new: `studioParallelMix` (7) and `studioVst3` (+2: the streamed export equals the
  pre-render). All pass with the stylesheet as committed.
- **Python: 55 OK**, new: `test_bridge_launcher`. It covers links, the setup against a fake registry, and a
  real bridge started and stopped through the launcher: the interface opened only while used, a web page
  refused, Stop refused while recording. The pedalboard test now runs instead of being skipped.
- Browser runs:
  - Start bridge: the button is shown with no bridge, opens the link, and the studio found the bridge 5.2 s
    after it started.
  - The 20-minute export on several cores.
  - The VST3 run.
  - Two hours.

**Not done / needs you**
- **A real third-party VST3 plugin.** pedalboard is installed (Python's per-user folder). Dragonfly Reverb
  (GPL) was downloaded from its GitHub release, but this session's permission check refused loading a
  downloaded plugin binary, so the host was tested with pedalboard's own Reverb. To use real plugins, install
  ones you trust into `%LOCALAPPDATA%\Programs\Common\VST3` (no admin) or `C:\Program Files\Common Files\VST3`;
  the DAW lists them.
- **The one-time setup was not run on this account.** It changes your registry, Start menu and the bridge's
  config, so it is yours to run: double-click `scripts\setup-bridge-launcher.cmd`.
- **Chrome's "Open Bhajan Planner Audio Bridge?" prompt** cannot be answered by the automated browser. The
  button's link, the launcher with a real bridge, and the registration (against a fake registry) were tested
  separately.
- **Frozen tracks are still held whole in memory.** Freezing is no longer needed for export speed, so freeze
  bhajan-length parts only.
- **The UI redesign (7e) is next.** The preview still renders on the page's main thread, 0.3 s ahead.

### 5g. Studio UI redesign, first pass (2026-11-28)

Asked for: the studio styled after two references (dark: a night sky, light: a sunrise), the system's own
layout kept but sorted, Swami's photo as a glowing cut-out portrait and the mandir as a glowing outline at the
top right.

- **Themes.** The studio follows the page theme (it was always dark before): `[data-theme="dark"]` is the
  night sky, light is the sunrise. Each theme defines the same 97 `--studio-*` tokens; the canvases (timeline,
  EQ, meters, curves) read them too. The studio's own light / dark switch is back in the header.
- **Header.** Lotus brand, module tabs, the cut-out portrait in a sun halo (rays, rings, lotus), Sri Yantra
  ornaments either side, drifting clouds. (A gilded mandir at the top right was made and later removed at
  the user's request; its images and script are archived outside the repo.) It folds away for more
  workspace; the choice is remembered on the laptop. Status bar: workspaces, session telemetry, engine
  resources.
- **Live Console.** Inputs (left) → channel strips, then the master bus (centre, in signal order) → broadcast
  and recording (right). CH1 vocals gold, CH2 instruments violet, master cyan, everywhere (strips, knobs,
  sliders, curves, DAW clips). LED meters; slider fills follow the value.
- **DAW.** Icon transport with a large play button, timecode readout, rounded clips and a glowing playhead,
  track headers aligned with the lanes (they were 2-6 px off), two toolbar rows on a 1366 px screen.
- **Artwork** (`public/images/studio/`). (The app redesign's R5 showed the free Brindavan photo here and R6.2
  removed the portrait below; on 2026-12-01 the user had the portrait restored and kept in the header, R7.1. Its
  sources and `make_portrait.py` / `segment_regions.py` stay out of the repo; they are in the git history.)
  `swami-colour.webp`: the first portrait of the redesign, which the user chose again after trying two other
  photos, refined: the black-and-white photo of Swami smiling down
  at the small disc in his hands, cut out with rembg's `birefnet-portrait` soft matte (the first version's
  matte was thresholded, hard-edged); where the photo shows no edge (dark hair against a black cabinet) the
  model's guessed edge is narrowed so it does not spread into a haze; the old background's light is taken
  out of the soft edges (pymatting foreground estimation); grain calmed, local contrast raised at the
  scales that still show at header size, exposure balanced locally (CLAHE), a soft light on the face.
  Coloured with his real colours (the user asked for them in place of the gold tone): Segment Anything
  regions (skin, hands, hair, robe, disc; `segment_regions.py`), each given the colour measured in the
  user's colour photos of him as it changes with lightness (saffron robe, warm brown skin, lighter palms,
  near-black hair), each region at its measured lightness (the film had rendered the orange robe as a
  light grey), teeth and glints white, smoother skin than hair and robe, a warm golden-hour grade with a
  little of the gold tone so it belongs with the halo and outline (the gold version is archived outside the
  repo). Head, shoulders, both hands and the disc, with the photo's own outline at
  the sides (the first version cut the hand and shoulder with straight edges); the robe dissolves into the
  lotus. The page outlines it in glowing gold and centres the sun on his head. (The at-the-microphones
  cut-out it replaced is archived outside the repo.) Star / mote textures for the sky. Drifting clouds
  after the user's reference images
  (`clouds-v3-{night,day}-{far,near,wisps}.webp`, from `make_clouds.py`), painted like the references:
  large soft billows with broad smooth shading and no surface texture, outlines that glow lighter against
  the sky; night a smoky nebula (deep blue to magenta-violet, lavender-pink lit tops, a warm rim, a haze of
  light, fine stardust), day white with lavender shadows and warm peach tops (v3: the user found v2's
  cotton texture and many small billows creepy; v1's billows were blurred balls); tiles that repeat
  seamlessly; two banks along the bottom of the header behind the artwork and thin high wisps, each sliding
  sideways at its own speed (nearer is faster: about 3, 4 and 6 px/s) with a slight bob on the near bank,
  the sun's light blended onto the clouds around the portrait. Transform-only animations (compositor, no
  repaints), still under reduced motion, hidden with the rest of the artwork in the folded header.
  `scripts/studio-art/` keeps the sources (photo and mattes) and the scripts, which reproduce the images
  exactly.
- **Caching.** The stylesheet URL carries its own revision (`pageCSSRev`), so a browser cannot pair the new
  markup with the old cached stylesheet.

Checked in the browser at 1366x768, 1536x730, 1680x1050 and 1920x1080 in both themes: the Live Console with
a test file playing (meters, spectrum), the DAW with a 90 s file (clips, mixer, EQ and compressor editors,
loudness report, quality checks), the dialogs. No page errors; 396 tests pass.

Open: the DAW still has no controls for buses, sends, sidechain, the post strip, automation clips, the editor
tools or VST3 (the rest of 7e); this pass restyled and sorted what exists. Inter comes from Google Fonts
(offline, the system font is used).

## 6. Order and effort (rough)
Phase 0 (2-3 d) → Phase 1 (3-4 d, highest value) → Phase 2 (4-5 d) → Phase 3 (5-7 d, can overlap Phase 2)
→ Phase 3b (3-4 d) → Phase 4 (2-3 d) → Phase 5 (1-2 d) → Phase 6 (1 d) → Phase 7a-d (3-5 weeks; 7d alone about 1-2 weeks). The UI redesign should start after Phase 3, binding to
`studio/core/store.js` instead of today's DOM-coupled code.
