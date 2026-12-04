# Live Studio architecture

The Live Studio (`/admin/live-stream`) records, broadcasts and publishes devotional sessions from one
laptop; the recorded stems are edited in the operator's own DAW (the studio had one of its own until
2026-12-04). This document describes how it is built. The bridge wire format is in
[bridge-protocol.md](bridge-protocol.md); the refactoring history and status are in
[studio-refactor-plan.md](studio-refactor-plan.md).

## Ground rules

These shape every part of the design:

- **Two channels.** The mixer sends **CH1 Vocals** and **CH2 Instruments** to a USB interface. They stay
  separate from the input pins to the stems.
- **Raw stays local.** Raw CH1/CH2 stems, the live stream copy and project files are stored on the laptop's
  SSD only. Nothing raw is ever uploaded, and there is no code path to upload it.
- **One upload, by hand.** Only the final MP3 (exported from the operator's own DAW) goes to Cloudflare R2,
  and only when the operator presses *Upload & publish* in the studio's Publish tab.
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
 │ Publish: final MP3 (from your DAW) ──► waveform + markers ──► Upload & publish ───────┐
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
their own tests. The two UI files (`live-stream-studio.js` for the live console, `live-stream-publish.js` for
Publish) render the interface and wire events to the modules.

| Module | Responsibility |
|---|---|
| `live-stream-dsp.js` (`LiveStreamDsp`) | All DSP maths: filters, EQ, the shared strip dynamics (gate, de-esser, compressor, true-peak limiter), loudness (BS.1770), drift compensator; also the offline FX racks and mastering helpers the former DAW used (kept with their tests). Loaded into the AudioWorklet scope. |
| `live-stream-worklet.js` | AudioWorklet processors: `bp-pro-dsp` (strip dynamics), `bp-dry-capture` (raw tap + sample clock + channel correlation), `bp-pcm-capture` (master to MP3 + loudness telemetry), `bp-asio-ingest` (bridge input). |
| `live-stream-schema.js` (`LiveStreamSchema`) | The console settings' versioned format (v2), with migrations and validation. Shared with the server. |
| `live-stream-graph.js` (`LiveStudioGraph`) | Builds the live audio graph and applies console settings to it. |
| `live-stream-broadcast.js` (`LiveStudioBroadcast`) | Broadcast state machine: go live, ingest socket, reconnect, stop. |
| `live-stream-bridge-protocol.js` | Bridge packet parsing, message routing, commands, version check. |
| `live-stream-store.js` (`LiveStudioStore`) | Observable studio state + lifecycle (`dispose()`). |
| `live-stream-meters.js` | Meter maths (peak/RMS, gain reduction, short-term LUFS). |
| `live-stream-recorder.js` (`LiveStudioRecorder`) | SSD recording (raw stems, stream copy), crash recovery, session vault (list, read for Save Stems, delete). |
| `live-stream-r2-upload.js` | Publishing the final MP3: direct-to-R2 upload (parts four at a time; with a journal an interrupted upload continues where it stopped), checksum computed in pieces, offline queue, publish call. |
| `live-stream-session-journal.js` (`LiveStreamSessionJournal`) | A session's journal: stems checked, console settings, an upload in progress, the publish. In the session folder (`session-journal.json`) for a recording; in the browser, one per date, for Publish's upload. Written one change at a time. |
| `live-stream-stem-check.js` (`LiveStreamStemCheck`) | The stems' check after Stop: format, sample alignment, fingerprints against the bridge's. |
| `live-stream-markers.js` (`LiveStreamMarkers`) | Bhajan markers suggested from the quiet between bhajans and the plan (from samples or a level envelope); checks before publishing; end times. |
| `live-stream-publish-model.js` (`LiveStreamPublishModel`) | Publish's logic: markers (the next planned bhajan, move, assign, typed times), the timestamps sent, the checks before publishing, the R2 key, drafts, the waveform built a minute at a time. |
| `live-stream-publish.js` | The Publish tab: the final MP3, its waveform (whole and close-up), playback, markers, publishing and updating the markers only. |
| `live-stream-containers.js` (`LiveStreamContainers`) | Incremental SHA-256, MP3 frame splitter, the Xing / Info frame test. |
| `live-stream-soundcheck.js` | Channel-isolation check (mono duplication detection) gating raw recording. |
| `live-stream-wav-utils.js` | WAV encode/decode, dithering, resampling (32-tap windowed sinc; for the usual rate pairs such as 48 -> 44.1 kHz the weights are computed once per pair), marker CSV. |
| `live-stream-fx-core.js` (`LiveStreamFxCore`) | Every effect as a stateful block processor and the loudness leveler; in the AudioWorklet it is the live loudness target. |
| `live-stream-ui-kit.js` | UI helpers shared by the live console and Publish (HiDPI canvases, palette, questions asked in the page). |
| `live-stream-encoder-worker.js` | LAME MP3 encoder (Web Worker). |
| `live-stream-bridge-socket-worker.js` | The bridge's live-input socket (Web Worker): audio goes straight to `bp-asio-ingest`, off the page's main thread. |

Load order matters and is set in `views/admin-live-stream.ejs`: `wav-utils`, `soundcheck`, `dsp`,
`schema`, `graph`, `broadcast`, `bridge-protocol`, `store`, `meters`, `ui-kit`, `containers`, `r2-upload`,
`bridge-storage`, `session-journal`, `recorder`, `fx-core`, `markers`, `stem-check`, `publish-model`, `studio`,
`publish`. Each script URL carries a `?v=` cache version; bump it whenever the file changes, or browsers keep
the old copy (the worklet depends on matching `live-stream-dsp.js` code).

The studio exposes `window.LiveStudioBridge` (the plan of its date, the markers taken live on a date, the
input channel catalog, `store`), `window.LiveStudioTabs` (`show("live" | "publish")`) and Publish exposes
`window.LiveStudioPublish` (`isPlaying()`, `isUploading()` for the decorations and the leave guard).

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
  `mapLiveMasterToStrip`), so an offline copy of a strip is exactly the live one.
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
  a long task on the page (decoding the final MP3 in Publish, a background tab) cannot starve the live input:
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
  session-journal.json                           where the session stands (stems checked, console settings)
  <date>_Audition_Markers.csv                    the markers taken live, for the operator's DAW
```

- **Crash safety.** A browser file stream only commits on `close()`, so stems are written as 30 s parts
  that are closed as they fill, and stitched on stop. After a crash or power loss, the parts are rebuilt
  into valid WAVs the next time the vault is listed or loaded (at most the open segment is lost).
- **Raw means raw.** The raw tap sits before trim, EQ and dynamics. Recording stems requires a verified
  two-channel source: the soundcheck blocks recording if both inputs carry the same (mono-summed) signal.
- **Stream copy.** While live, every encoded MP3 chunk is also written to the session folder, including
  during network outages; stems recorded while live join the same session folder.

## Publishing

**After Stop.** Both stems are checked (`live-stream-stem-check.js`): WAV format, the same number of frames
(sample-aligned) and a SHA-256 of their PCM. In bridge mode the bridge fingerprints the stems while writing
them and hashes the files on disk, so "identical to what was recorded" is proven without the browser reading
the files. The result and the session's console settings go into its journal; the recordings list shows
where it stands ("Stems verified (bit-exact)"). The stems are then edited, mixed and mastered in the
operator's own DAW; the *Markers* panel exports the markers taken live ("Set Live") as a CSV it can import.

**Publish** (the studio's second tab, `public/js/live-stream-publish.js`):

1. *The final recording*: an MP3 only. It plays from the disk through an `<audio>` element; nothing is read
   into memory whole. Its waveform is built a minute at a time: the file is read in 1 MB slices, split into
   whole MP3 frames (`createMp3FrameSplitter`; the Xing / Info frame is skipped), and each minute of frames
   (with the two frames before it, which the first one borrows bits from) is decoded by `decodeAudioData` in
   an `OfflineAudioContext` at the file's own rate and placed by its frame position. The same pass sums the
   level of each half second. Measured: a two-hour 117 MB MP3 in 19 s, the page's heap peaking at 84 MB. A
   variable-bitrate file is noted (a listener's jump can land up to a second away).
2. *Markers*: at the playhead (**M**), by dragging on the whole recording or the close-up (15 s, 1 min or
   5 min), by typing a time, *Suggest from the gaps* (`Markers.suggestMarkers` on the level envelope, given
   the plan in order, "suggested" until touched or confirmed), the markers taken live, or the ones already
   published. A new marker takes the bhajan the plan says comes next after the marker before it, skipping
   those already marked. The markers are kept in the browser per date while they are placed (a reload keeps
   them) and the plan list shows which bhajans are marked.
3. *Publish*: the checks (a marker without its bhajan or past the end stops it; planned bhajans without a
   marker, suggestions not looked at, another order: asked first). The file's SHA-256 is computed in pieces and
   names its key, `recordings/<date>/session-<date>/final-master-<12 hex>.mp3`: the same file always has the
   same key, so a second press continues an interrupted upload (a journal per date in `localStorage`
   records the upload id and every finished part), and a corrected file gets a new address (no cached copy
   of the old one is served under it). The browser asks Railway for presigned URLs and PUTs the file straight
   to R2 (multipart above 8 MB, four parts at a time), then calls `/r2/publish` with the markers as timestamps
   (whole seconds, each ending where the next begins) and `clear_timestamps`. The server
   (`services/r2UploadService.js`) upserts `SessionAudio` for the date (idempotent on retry), replaces the
   timestamps and links them to the plan by `submission_id` (or by title) and optionally notifies devotees.
   A date that already has a recording: only a super admin can replace it (the server refuses others); any
   admin can *Update the published markers only* (`POST /admin/api/sessions/:date/audio/timestamps`).
   Failed or offline uploads are queued for *Retry queued uploads*; a large file is chosen again for it.

R2 keys are `recordings/<date>/<project>/<file>`. The server refuses any key outside `recordings/`, another
date's folder, raw or live-copy file names, non-audio types and non-final roles. The bucket's CORS policy must
allow PUT from the app origin and expose `ETag` (see the plan, *Required one-time setup*).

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
| Recording manifest | `project.json` in the session folder | "2.0" | `live-stream-recorder.js` |
| Session journal | `session-journal.json` in the session folder; `bp_publish_journal_<date>` in the browser (Publish's upload) | 1 | `live-stream-session-journal.js` |
| Publish draft | `bp_publish_draft_<date>` in the browser (the markers being placed) | 1 | `live-stream-publish-model.js` |
| Bridge protocol | local WebSocket | 3 | `scripts/bp_bridge/protocol.py`, `live-stream-bridge-protocol.js` |

(The studio's former DAW also kept `StudioProject` rows and `daw-project.json` files; they are no longer read
or written, and the `studio_projects` table is left in place untouched.)

Readers always migrate: older files upgrade on load, damaged values are repaired before they reach the
DSP, and files from a newer app version are refused with a clear message instead of being half-read.
When a format changes, add a migration step and bump its version.

## Tests

`npm test` runs everything (Node test runner; the Python bridge tests run from `tests/bridgePython.test.js`
and are skipped without Python).

| Area | Tests |
|---|---|
| DSP: live == offline render, golden hashes from the original worklet | `studioDspParity`, `studioConsoleStrip` |
| Live graph wiring (mock AudioContext records every connection) | `studioLiveGraph` |
| Effect processors: identical to the offline functions, block-size independent; the stereo convolver against direct convolution | `studioFxCore` |
| Resampler speed and samples | `studioPerformance` |
| Bridge ingest jitter buffer / drift | `studioDriftCompensator` |
| Recording crash safety, stream copy, upload guard; data-loss cases | `studioRecorderCrashSafety`, `studioPhase1DataLoss` |
| Broadcast state machine, relay health, R2 service | `studioBroadcast`, `studioServerPhase5` |
| Formats and migrations | `studioSchema` |
| Bridge protocol (incl. packets packed by Python), Python routing / version / names, storage; the launcher (links, setup against a fake registry, a real bridge started and stopped, the interface opened only while used) | `studioBridgeProtocol`, `tests/python/` |
| No undefined variables in any studio script (ESLint `no-undef`) | `studioNoUndefinedRefs` |
| Stem check, journal, markers, resumable and cancellable upload | `studioStemCheck`, `studioSessionJournal`, `studioMarkers`, `studioUploadResume`, `studioUploadCancel` |
| Publish: markers and the next planned bhajan, timestamps, checks, the R2 key the server accepts, drafts, the waveform built in pieces, the page's wiring | `studioPublish` |
| SHA-256 and the MP3 frame splitter | `studioContainers` |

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
