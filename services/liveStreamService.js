const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const LiveStream = require("../models/LiveStream");

const ALLOWED_BITRATES = new Set([128, 192, 256, 320]);
// 128 kbps unless the studio asks for more (release plan S4.7): listeners are mostly on phones and mobile data, where
// 320 kbps stalled; for a voice and harmonium 128 kbps stereo MP3 is clear.
const DEFAULT_BITRATE = 128;
const MAX_BURST_BYTES = 160 * 1024; // what is kept for a player continuing after its answer ended
// A new listener starts with the last few seconds, by time and not by bytes (release plan S4.7: 160 KB was 4 s at
// 320 kbps but 10 s at 128 kbps, ten seconds behind the hall).
const BURST_SECONDS = 4;
// The hall's audio stopped coming this long ago: a new listener gets no burst, which would be old audio played as
// if it were live (release plan S4.1).
const STALE_BURST_MS = 3000;
const MAX_LISTENER_QUEUE_BYTES = 192 * 1024;
// Listener limits (audit P3.4). A listener whose connection cannot take the stream is skipped while more
// than MAX_LISTENER_QUEUE_BYTES wait for it, and dropped after SLOW_LISTENER_MS of that (it was skipped
// forever: the old 512 KB threshold could never be reached). An event-stream client with more than
// MAX_SSE_QUEUE_BYTES waiting is dropped (its browser reconnects).
const MAX_SSE_QUEUE_BYTES = 64 * 1024;
// One hall's singers share a Wi-Fi address, so the per-address caps are wide: they stop one machine from
// opening thousands of connections, not a hall from listening.
const LISTENER_CAPS = { audio: 1000, audioPerAddress: 100, events: 3000, eventsPerAddress: 200 };
// Status events go out at most once a second (each join or leave sent one to everyone: N x N).
const STATUS_EVENT_MIN_MS = 1000;
// Railway ends an HTTP response after 15 minutes: each listener's audio answer ends cleanly before that, at
// the start of an MP3 frame, and the player continues from that byte (a listener id and the burst buffer),
// so no audio is lost or repeated. The event stream ends at the same age; browsers reconnect it at once.
const AUDIO_RESPONSE_MAX_MS = 14 * 60 * 1000;
const EVENTS_RESPONSE_MAX_MS = 14 * 60 * 1000;
const RESUME_CURSOR_MS = 60 * 1000;
const LISTENER_ID = /^[A-Za-z0-9_-]{8,64}$/;
// Relay health and the stream's lifetime (overridable in tests):
//  - heartbeat: ping the broadcaster; no pong by the next ping means the laptop's connection is gone
//    (a network drop often closes nothing), so it is terminated and the reconnect grace period starts.
//  - stall: connected but no audio for this long -> listeners see sourceState "stalled".
//  - grace: after the broadcaster's connection drops, how long the stream waits for it. 25 s ended every
//    broadcast a short Wi-Fi drop interrupted (audit P3.3).
//  - connectDeadline: after "Go live", the studio's socket must connect within this, or the stream ends
//    (it stayed "live (waiting)" forever).
//  - resumeWindow: a stream cut by a restart of the app, or whose broadcaster was lost, can be resumed by
//    its studio for this long: the same stream and listeners' links, and no second notification.
//  - slowListener, audioResponseMax, eventsResponseMax, statusEventMin: the listener limits above.
const relayTiming = {
  slowListenerMs: 5 * 1000,
  audioResponseMaxMs: AUDIO_RESPONSE_MAX_MS,
  eventsResponseMaxMs: EVENTS_RESPONSE_MAX_MS,
  statusEventMinMs: STATUS_EVENT_MIN_MS,
  ssePingMs: 25 * 1000,
  heartbeatMs: 15 * 1000,
  stallMs: 5 * 1000,
  watchdogMs: 1000,
  graceMs: 120 * 1000,
  connectDeadlineMs: 60 * 1000,
  resumeWindowMs: 15 * 60 * 1000
};
const RESUMABLE_END_REASONS = new Set(["restart", "broadcaster_lost"]);
// The relay accepts the studio's socket and closes it with this code when its token is not the live
// stream's (the app restarted, or the stream ended): the studio can tell that from a network drop and ask
// to resume, instead of retrying a raw 401 that browsers only report as 1006.
const UNKNOWN_STREAM_CLOSE_CODE = 4401;

class LiveStreamError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}
let heartbeatTimer = null;
let watchdogTimer = null;

const DEFAULT_PRESETS = [
  {
    id: "builtin-mandir-studio",
    name: "Mandir Bhajan Studio",
    description: "Balanced 2-bus harmonium warmth, clear vocals, vocal leveling & soft hall reverb",
    isBuiltIn: true,
    config: {
      mode: "split",
      swapChannels: false,
      inst: { gain: 100, mute: false, hpf: 45, hpfSlope: 12, lpf: 20000, low: 1.5, mid: 0, high: -1.0, comp: false, reverbSend: 65, preFaderSend: false },
      vocal: { gain: 112, mute: false, hpf: 85, hpfSlope: 12, lpf: 20000, low: 0.5, mid: 2.5, deesser: 2.5, high: 1.5, comp: true, reverbSend: 100, preFaderSend: false },
      reverb: { preset: "medium_prayer_hall", wet: 14, decay: 1.4, preDelayMs: 20, toneHz: 7600, roomSize: 62, stereoWidth: 110 },
      master: { b80: 0.5, b250: -1.5, b1k: 0, b3k5: 1.5, b10k: 1.0, glueComp: true, limiter: true, gain: 100, bypass: false }
    }
  },
  {
    id: "builtin-warm-hall",
    name: "Warm Devotional Hall",
    description: "Lush bhajan hall ambience with gentle high-end smoothness",
    isBuiltIn: true,
    config: {
      mode: "split",
      swapChannels: false,
      inst: { gain: 105, mute: false, hpf: 40, hpfSlope: 12, lpf: 18500, low: 2.0, mid: 0.5, high: -1.5, reverbSend: 80 },
      vocal: { gain: 110, mute: false, hpf: 80, hpfSlope: 12, lpf: 20000, low: 1.5, mid: 1.5, deesser: 2.5, high: 0.5, comp: true, reverbSend: 115 },
      reverb: { preset: "large_mandir_hall", wet: 22, decay: 2.1, preDelayMs: 32, toneHz: 6500, roomSize: 82, stereoWidth: 120 },
      master: { b80: 1.0, b250: -1.0, b1k: 0, b3k5: 1.0, b10k: 0.5, glueComp: true, limiter: true, gain: 100, bypass: false }
    }
  },
  {
    id: "builtin-vocal-forward",
    name: "Vocal Forward / Bhajan Session",
    description: "Pulls instruments back slightly and lifts vocal lyric intelligibility",
    isBuiltIn: true,
    config: {
      mode: "split",
      swapChannels: false,
      inst: { gain: 85, mute: false, hpf: 60, hpfSlope: 12, lpf: 18000, low: 0, mid: -2.0, high: -1.5, reverbSend: 55 },
      vocal: { gain: 120, mute: false, hpf: 95, hpfSlope: 24, lpf: 20000, low: -1.0, mid: 4.0, deesser: 3.5, high: 2.5, comp: true, reverbSend: 95 },
      reverb: { preset: "small_mandir", wet: 12, decay: 1.1, preDelayMs: 14, toneHz: 8400, roomSize: 42, stereoWidth: 95 },
      master: { b80: -0.5, b250: -2.5, b1k: 0.5, b3k5: 2.5, b10k: 1.5, glueComp: true, limiter: true, gain: 100, bypass: false }
    }
  },
  {
    id: "builtin-tabla-harmonium",
    name: "Harmonium & Tabla Crisp",
    description: "Tight tabla low-end punch and articulated reed/manjira harmonics",
    isBuiltIn: true,
    config: {
      mode: "split",
      swapChannels: false,
      inst: { gain: 108, mute: false, hpf: 38, hpfSlope: 12, lpf: 20000, low: 3.0, mid: 1.0, high: 2.0, comp: true, compAttackMs: 18, reverbSend: 50 },
      vocal: { gain: 110, mute: false, hpf: 85, hpfSlope: 12, lpf: 20000, low: 0, mid: 2.0, deesser: 2.5, high: 2.0, comp: true, reverbSend: 95 },
      reverb: { preset: "studio_room", wet: 10, decay: 0.9, preDelayMs: 10, toneHz: 8800, roomSize: 35, stereoWidth: 90 },
      master: { b80: 1.5, b250: -2.0, b1k: 0, b3k5: 2.0, b10k: 2.5, glueComp: true, limiter: true, gain: 100, bypass: false }
    }
  },
  {
    id: "builtin-natural-instruments",
    name: "Natural Instruments",
    description: "Uncolored acoustic balance preserving harmonium sustain and tabla room decay",
    isBuiltIn: true,
    config: {
      mode: "split",
      swapChannels: false,
      inst: { gain: 100, mute: false, hpf: 38, hpfSlope: 12, lpf: 20000, low: 0.5, mid: 0, high: 0.5, reverbSend: 60 },
      vocal: { gain: 108, mute: false, hpf: 80, hpfSlope: 12, lpf: 20000, low: 0, mid: 1.0, deesser: 2.0, high: 0.5, comp: true, reverbSend: 95 },
      reverb: { preset: "medium_prayer_hall", wet: 12, decay: 1.2, preDelayMs: 18, toneHz: 7800, roomSize: 55, stereoWidth: 105 },
      master: { b80: 0, b250: -1.0, b1k: 0, b3k5: 0.5, b10k: 0.5, glueComp: true, limiter: true, gain: 100, bypass: false }
    }
  },
  {
    id: "builtin-harmonium-clarity",
    name: "Harmonium Clarity",
    description: "Cuts boxiness and highlights warm harmonium reeds alongside clean lead vocals",
    isBuiltIn: true,
    config: {
      mode: "split",
      swapChannels: false,
      inst: { gain: 104, mute: false, hpf: 48, hpfSlope: 12, lpf: 18500, low: 1.5, mid: 1.0, midFreq: 1100, midQ: 1.1, high: -1.5, reverbSend: 65 },
      vocal: { gain: 110, mute: false, hpf: 85, hpfSlope: 12, lpf: 20000, low: 0, mid: 2.0, deesser: 2.5, high: 1.0, comp: true, reverbSend: 100 },
      reverb: { preset: "medium_prayer_hall", wet: 14, decay: 1.4, preDelayMs: 20, toneHz: 7600, roomSize: 62, stereoWidth: 110 },
      master: { b80: 0.5, b250: -2.0, b1k: 0.5, b3k5: 1.0, b10k: 0.5, glueComp: true, limiter: true, gain: 100, bypass: false }
    }
  },
  {
    id: "builtin-tabla-definition",
    name: "Tabla Definition",
    description: "Defined bayam bass punch and clean dayan transient snap with soft vocal glue",
    isBuiltIn: true,
    config: {
      mode: "split",
      swapChannels: false,
      inst: { gain: 106, mute: false, hpf: 36, hpfSlope: 12, lpf: 20000, low: 2.5, mid: 0.5, midFreq: 350, midQ: 1.2, high: 2.5, comp: true, compAttackMs: 20, reverbSend: 45 },
      vocal: { gain: 110, mute: false, hpf: 85, hpfSlope: 12, lpf: 20000, low: 0, mid: 1.5, deesser: 2.5, high: 1.5, comp: true, reverbSend: 95 },
      reverb: { preset: "small_mandir", wet: 11, decay: 1.0, preDelayMs: 12, toneHz: 8500, roomSize: 40, stereoWidth: 95 },
      master: { b80: 1.5, b250: -2.0, b1k: 0, b3k5: 1.5, b10k: 2.0, glueComp: true, limiter: true, gain: 100, bypass: false }
    }
  },
  {
    id: "builtin-natural-vocal",
    name: "Natural Vocal",
    description: "Gentle rumble removal and transparent dynamic de-essing with minimal coloring",
    isBuiltIn: true,
    config: {
      mode: "split",
      swapChannels: false,
      inst: { gain: 96, mute: false, hpf: 45, hpfSlope: 12, lpf: 20000, low: 0.5, mid: -0.5, high: -0.5, reverbSend: 60 },
      vocal: { gain: 110, mute: false, hpf: 80, hpfSlope: 12, lpf: 20000, low: 0.5, mid: 1.0, deesser: 2.5, high: 1.0, comp: true, reverbSend: 100 },
      reverb: { preset: "medium_prayer_hall", wet: 14, decay: 1.4, preDelayMs: 20, toneHz: 7600, roomSize: 62, stereoWidth: 110 },
      master: { b80: 0, b250: -1.0, b1k: 0, b3k5: 1.0, b10k: 0.5, glueComp: true, limiter: true, gain: 100, bypass: false }
    }
  },
  {
    id: "builtin-vocal-presence",
    name: "Vocal Presence",
    description: "Articulate devotion lyrics for soloists and chorus lead without harsh sibilance",
    isBuiltIn: true,
    config: {
      mode: "split",
      swapChannels: false,
      inst: { gain: 90, mute: false, hpf: 55, hpfSlope: 12, lpf: 18500, low: 0, mid: -1.5, high: -1.0, reverbSend: 55 },
      vocal: { gain: 116, mute: false, hpf: 90, hpfSlope: 24, lpf: 20000, low: -0.5, mid: 3.0, deesser: 3.5, high: 2.0, comp: true, reverbSend: 105 },
      reverb: { preset: "vocal_plate", wet: 15, decay: 1.25, preDelayMs: 18, toneHz: 9500, roomSize: 52, stereoWidth: 115 },
      master: { b80: 0, b250: -2.0, b1k: 0.5, b3k5: 2.0, b10k: 1.5, glueComp: true, limiter: true, gain: 100, bypass: false }
    }
  },
  {
    id: "builtin-full-bhajan-ensemble",
    name: "Full Bhajan Ensemble",
    description: "Broadcast-ready live mix tuned for a full Bhajan Session in the mandir",
    isBuiltIn: true,
    config: {
      mode: "split",
      swapChannels: false,
      inst: { gain: 102, mute: false, hpf: 42, hpfSlope: 12, lpf: 20000, low: 1.5, mid: -0.5, high: 0.5, reverbSend: 70 },
      vocal: { gain: 114, mute: false, hpf: 85, hpfSlope: 12, lpf: 20000, low: 0.5, mid: 2.0, deesser: 3.0, high: 1.5, comp: true, reverbSend: 105 },
      reverb: { preset: "medium_prayer_hall", wet: 18, decay: 1.6, preDelayMs: 24, toneHz: 7400, roomSize: 68, stereoWidth: 115 },
      master: { b80: 0.5, b250: -1.8, b1k: 0, b3k5: 1.5, b10k: 1.0, glueComp: true, limiter: true, gain: 100, bypass: false }
    }
  },
  {
    id: "builtin-flat",
    name: "Flat / Pass-Through (Limiter Only)",
    description: "Zero EQ or reverb coloring with broadcast safety brickwall limiter",
    isBuiltIn: true,
    config: {
      mode: "split",
      swapChannels: false,
      inst: { gain: 100, mute: false, hpf: 20, hpfSlope: 12, lpf: 20000, low: 0, mid: 0, high: 0, reverbSend: 0 },
      vocal: { gain: 100, mute: false, hpf: 20, hpfSlope: 12, lpf: 20000, low: 0, mid: 0, deesser: 0, high: 0, comp: false, reverbSend: 0 },
      reverb: { preset: "studio_room", wet: 0, decay: 1.2, preDelayMs: 12, toneHz: 9000, roomSize: 30, stereoWidth: 100 },
      master: { b80: 0, b250: 0, b1k: 0, b3k5: 0, b10k: 0, glueComp: false, limiter: true, gain: 100, bypass: true }
    }
  }
];

const state = {
  isLive: false,
  streamId: null,
  title: "Live Bhajan Session",
  sessionDate: null,
  bitrateKbps: 128,
  accessMode: "public",
  startedAt: null,
  startedByName: null,
  nowSinging: null,
  ingestToken: null,
  broadcasterWs: null,
  broadcasterConnected: false,
  disconnectGraceTimer: null,
  peakListeners: 0,
  bytesReceived: 0,
  lastChunkAt: null,
  broadcasterConnectedAt: null,
  sourceStalled: false,
  // Bumped by every start and stop: a timer or a socket of an earlier stream then changes nothing.
  generation: 0,
  connectDeadlineTimer: null
};

// Start and stop run one at a time, in order (two clicks, or a stop racing a start, used to interleave).
let lifecycle = Promise.resolve();
function serialized(fn) {
  const run = lifecycle.then(fn, fn);
  lifecycle = run.then(
    () => {},
    () => {}
  );
  return run;
}

function clearConnectDeadline() {
  if (state.connectDeadlineTimer) {
    clearTimeout(state.connectDeadlineTimer);
    state.connectDeadlineTimer = null;
  }
}

function armConnectDeadline() {
  clearConnectDeadline();
  const generation = state.generation;
  state.connectDeadlineTimer = setTimeout(() => {
    state.connectDeadlineTimer = null;
    serialized(async () => {
      if (state.generation === generation && state.isLive && !state.broadcasterConnectedAt) {
        await stopStreamNow({ reason: "no_broadcaster" });
      }
    }).catch(() => {});
  }, relayTiming.connectDeadlineMs);
  if (state.connectDeadlineTimer.unref) state.connectDeadlineTimer.unref();
}

let burstChunks = [];
let burstBytes = 0;
// The stream offset of the burst buffer's first byte, and the synced burst kept until the next chunk
// (every new listener used to concatenate the whole buffer again).
let burstStartOffset = 0;
let cachedSyncedBurst = null;

const audioListeners = new Set();
const sseClients = new Set();
let wssInstance = null;
// Per listener: { address, since, lid, slowSince }; per address: open connections.
const listenerInfo = new WeakMap();
const audioPerAddress = new Map();
const eventsPerAddress = new Map();
// Where a listener's last answer ended (listener id -> { offset, at }), so its next answer continues there.
const resumeCursors = new Map();

function countUp(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
}

function countDown(map, key) {
  const n = (map.get(key) || 0) - 1;
  if (n > 0) map.set(key, n);
  else map.delete(key);
}

/** Whether one more listener (kind "audio" or "events") from this address is accepted. */
function canAccept(kind, address) {
  if (kind === "audio") {
    return audioListeners.size < LISTENER_CAPS.audio && (audioPerAddress.get(address) || 0) < LISTENER_CAPS.audioPerAddress;
  }
  return sseClients.size < LISTENER_CAPS.events && (eventsPerAddress.get(address) || 0) < LISTENER_CAPS.eventsPerAddress;
}

function dropAudioListener(res) {
  if (!audioListeners.delete(res)) return false;
  const info = listenerInfo.get(res);
  if (info) countDown(audioPerAddress, info.address);
  scheduleStatusEvent();
  return true;
}

function dropSseClient(res) {
  if (!sseClients.delete(res)) return false;
  const info = listenerInfo.get(res);
  if (info) {
    countDown(eventsPerAddress, info.address);
    clearInterval(info.pingTimer);
  }
  return true;
}

function destroyQuietly(res) {
  try {
    res.destroy();
  } catch {
    // ignore socket cleanup error
  }
}

let statusTimer = null;
let lastStatusEventAt = 0;
// At most one status event per statusEventMinMs: the first at once, the rest folded into one at the end of
// the interval.
function scheduleStatusEvent() {
  if (statusTimer) return;
  const wait = lastStatusEventAt + relayTiming.statusEventMinMs - Date.now();
  if (wait <= 0) {
    broadcastSseEvent("status");
    return;
  }
  statusTimer = setTimeout(() => {
    statusTimer = null;
    broadcastSseEvent("status");
  }, wait);
  if (statusTimer.unref) statusTimer.unref();
}

function findMpegSyncOffset(buf) {
  if (!buf || buf.length < 2) return -1;
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0 && (buf[i + 1] & 0x06) !== 0x00) {
      return i;
    }
  }
  return -1;
}

function getSyncedBurstBuffer() {
  if (burstChunks.length === 0) return null;
  if (cachedSyncedBurst) return cachedSyncedBurst;
  const all = Buffer.concat(burstChunks);
  const wanted = Math.round(((state.bitrateKbps || 128) * 1000 * BURST_SECONDS) / 8);
  const combined = all.length > wanted ? all.subarray(all.length - wanted) : all;
  const syncOffset = findMpegSyncOffset(combined);
  if (syncOffset < 0) return null;
  cachedSyncedBurst = syncOffset === 0 ? combined : combined.subarray(syncOffset);
  return cachedSyncedBurst;
}

// The burst bytes from a stream offset on, or null when that offset has left the buffer.
function burstFrom(offset) {
  const end = burstStartOffset + burstBytes;
  if (!Number.isFinite(offset) || offset < burstStartOffset || offset > end) return null;
  return Buffer.concat(burstChunks).subarray(offset - burstStartOffset);
}

function appendBurstChunk(buf) {
  burstChunks.push(buf);
  burstBytes += buf.length;
  cachedSyncedBurst = null;
  while (burstBytes > MAX_BURST_BYTES && burstChunks.length > 1) {
    const removed = burstChunks.shift();
    burstBytes -= removed.length;
    burstStartOffset += removed.length;
  }
}

function clearBurst() {
  burstChunks = [];
  burstBytes = 0;
  burstStartOffset = 0;
  cachedSyncedBurst = null;
  resumeCursors.clear();
}

function clearGraceTimer() {
  if (state.disconnectGraceTimer) {
    clearTimeout(state.disconnectGraceTimer);
    state.disconnectGraceTimer = null;
  }
}

function getPublicState() {
  return {
    isLive: state.isLive,
    streamId: state.streamId,
    title: state.title,
    sessionDate: state.sessionDate,
    bitrateKbps: state.bitrateKbps,
    accessMode: state.accessMode,
    startedAt: state.startedAt,
    startedByName: state.startedByName,
    nowSinging: state.nowSinging,
    broadcasterConnected: state.broadcasterConnected,
    // offline | waiting (no broadcaster connected yet / reconnecting) | live | stalled (connected, no audio)
    sourceState: !state.isLive
      ? "offline"
      : !state.broadcasterConnected
        ? "waiting"
        : state.sourceStalled
          ? "stalled"
          : "live",
    listenerCount: audioListeners.size,
    peakListeners: state.peakListeners
  };
}

// What listeners' event feeds get: the public state without the broadcasting admin's name (audit P2.15).
function listenerState() {
  const { startedByName, ...rest } = getPublicState(); // eslint-disable-line no-unused-vars
  return rest;
}

function broadcastSseEvent(eventName = "status") {
  if (eventName === "status") {
    lastStatusEventAt = Date.now();
    if (statusTimer) {
      clearTimeout(statusTimer);
      statusTimer = null;
    }
  }
  if (sseClients.size === 0) return;
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(listenerState())}\n\n`;
  for (const res of sseClients) {
    if (res.writableEnded || res.destroyed || res.writableLength > MAX_SSE_QUEUE_BYTES) {
      dropSseClient(res);
      destroyQuietly(res);
      continue;
    }
    try {
      res.write(payload);
    } catch {
      dropSseClient(res);
    }
  }
}

// Something to do once the hall's audio is flowing in this stream (release plan S4.3: "Live now" went out when Go
// Live was pressed, before any sound, and listeners who tapped it heard nothing).
const AUDIO_FLOWING_SECONDS = 2;
let onAudioFlowing = null; // { generation, fn }

function whenAudioFlows(fn) {
  onAudioFlowing = typeof fn === "function" ? { generation: state.generation, fn } : null;
}

function runWhenAudioFlows() {
  if (!onAudioFlowing) return;
  if (state.bytesReceived < ((state.bitrateKbps || DEFAULT_BITRATE) * 1000 * AUDIO_FLOWING_SECONDS) / 8) return;
  const waiting = onAudioFlowing;
  onAudioFlowing = null;
  if (waiting.generation !== state.generation) return;
  setImmediate(() => {
    Promise.resolve()
      .then(waiting.fn)
      .catch((err) => console.warn("[LiveStream] After the audio began:", err && err.message));
  });
}

function broadcastAudioChunk(chunk) {
  if (!state.isLive || !chunk || chunk.length === 0) return;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (buf.length === 0) return;

  const chunkOffset = state.bytesReceived; // the stream offset of this chunk's first byte
  state.bytesReceived += buf.length;
  const now = Date.now();
  state.lastChunkAt = now;
  runWhenAudioFlows();
  if (state.sourceStalled) {
    state.sourceStalled = false;
    broadcastSseEvent("status");
  }
  appendBurstChunk(buf);
  // Where a frame starts in this chunk: an answer that is old enough ends there.
  let frameStart = null;

  for (const res of audioListeners) {
    if (res.writableEnded || res.destroyed) {
      dropAudioListener(res);
      continue;
    }
    const info = listenerInfo.get(res) || {};
    if (res.writableLength > MAX_LISTENER_QUEUE_BYTES) {
      // Skipped while its connection cannot keep up; dropped if that lasts (its player reconnects).
      if (!info.slowSince) info.slowSince = now;
      if (now - info.slowSince > relayTiming.slowListenerMs) {
        dropAudioListener(res);
        destroyQuietly(res);
      }
      continue;
    }
    info.slowSince = null;
    if (info.since && now - info.since > relayTiming.audioResponseMaxMs) {
      if (frameStart === null) frameStart = findMpegSyncOffset(buf);
      if (frameStart >= 0) {
        try {
          if (frameStart > 0) res.write(buf.subarray(0, frameStart));
          if (info.lid) resumeCursors.set(info.lid, { offset: chunkOffset + frameStart, at: now });
          res.end();
        } catch {
          // ignore: the listener reconnects either way
        }
        dropAudioListener(res);
        continue;
      }
    }
    try {
      res.write(buf);
    } catch {
      dropAudioListener(res);
    }
  }
  for (const [lid, cursor] of resumeCursors) {
    if (now - cursor.at > RESUME_CURSOR_MS) resumeCursors.delete(lid);
  }
}

// options: { address, lid } (the listener's address for the caps, and its player's listener id).
function addAudioListener(req, res, options = {}) {
  const address = options.address || "unknown";
  const lid = typeof options.lid === "string" && LISTENER_ID.test(options.lid) ? options.lid : null;
  audioListeners.add(res);
  listenerInfo.set(res, { address, since: Date.now(), lid, slowSince: null });
  countUp(audioPerAddress, address);
  if (audioListeners.size > state.peakListeners) {
    state.peakListeners = audioListeners.size;
    if (state.streamId) {
      LiveStream.update(
        { peak_listeners: state.peakListeners, updated_at: new Date() },
        { where: { id: state.streamId } }
      ).catch(() => {});
    }
  }

  // A player continuing after its answer ended gets the stream from exactly that byte; others the burst.
  const cursor = lid ? resumeCursors.get(lid) : null;
  if (cursor) resumeCursors.delete(lid);
  const continued = cursor ? burstFrom(cursor.offset) : null;
  const stale = state.sourceStalled || !state.lastChunkAt || Date.now() - state.lastChunkAt > STALE_BURST_MS;
  const initialBurst = continued || (stale ? null : getSyncedBurstBuffer());
  if (initialBurst && initialBurst.length > 0 && !res.writableEnded && !res.destroyed) {
    try {
      res.write(initialBurst);
    } catch {
      dropAudioListener(res);
      return;
    }
  }

  scheduleStatusEvent();

  const cleanup = () => {
    dropAudioListener(res);
  };
  req.on("close", cleanup);
  req.on("aborted", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
}

// options: { address } (for the caps).
function addSseClient(req, res, options = {}) {
  const address = options.address || "unknown";
  const since = Date.now();
  sseClients.add(res);
  const info = { address, since, pingTimer: null };
  listenerInfo.set(res, info);
  countUp(eventsPerAddress, address);
  try {
    // retry: the browser reconnects 2 s after this answer ends (at 14 minutes, or a restart).
    res.write(`retry: 2000\nevent: status\ndata: ${JSON.stringify(listenerState())}\n\n`);
  } catch {
    dropSseClient(res);
    return;
  }

  info.pingTimer = setInterval(() => {
    if (res.writableEnded || res.destroyed || res.writableLength > MAX_SSE_QUEUE_BYTES) {
      dropSseClient(res);
      destroyQuietly(res);
      return;
    }
    if (Date.now() - since > relayTiming.eventsResponseMaxMs) {
      dropSseClient(res);
      try {
        res.end();
      } catch {
        // ignore
      }
      return;
    }
    try {
      res.write(": ping\n\n");
    } catch {
      dropSseClient(res);
    }
  }, relayTiming.ssePingMs);
  if (info.pingTimer.unref) info.pingTimer.unref();

  const cleanup = () => {
    dropSseClient(res);
  };
  req.on("close", cleanup);
  req.on("aborted", cleanup);
  res.on("close", cleanup);
}

function startStream(options = {}) {
  return serialized(() => (options && options.resumeToken ? resumeStreamNow(options.resumeToken) : startStreamNow(options)));
}

async function startStreamNow({
  title,
  sessionDate = null,
  bitrateKbps = DEFAULT_BITRATE,
  accessMode = "public",
  adminId = null,
  adminName = "Admin"
} = {}) {
  if (state.isLive) {
    await stopStreamNow({ reason: "replaced" });
  }

  clearGraceTimer();
  const parsedBitrate = Number(bitrateKbps);
  const cleanBitrate = ALLOWED_BITRATES.has(parsedBitrate) ? parsedBitrate : DEFAULT_BITRATE;
  const cleanMode = accessMode === "singers_only" ? "singers_only" : "public";
  const cleanTitle = String(title || "Live Bhajan Session").trim().slice(0, 140) || "Live Bhajan Session";
  const cleanToken = crypto.randomBytes(32).toString("hex");
  const now = new Date();

  const record = await LiveStream.create({
    status: "live",
    title: cleanTitle,
    session_date: sessionDate || null,
    bitrate_kbps: cleanBitrate,
    access_mode: cleanMode,
    started_by_admin_id: adminId || null,
    started_by_name: adminName || "Admin",
    started_at: now,
    peak_listeners: 0,
    ingest_token_hash: hashToken(cleanToken),
    created_at: now,
    updated_at: now
  });

  state.isLive = true;
  state.streamId = record.id;
  state.title = cleanTitle;
  state.sessionDate = sessionDate || null;
  state.bitrateKbps = cleanBitrate;
  state.accessMode = cleanMode;
  state.startedAt = now.toISOString();
  state.startedByName = adminName || "Admin";
  state.nowSinging = null;
  state.ingestToken = cleanToken;
  state.broadcasterWs = null;
  state.broadcasterConnected = false;
  state.peakListeners = 0;
  state.bytesReceived = 0;
  state.lastChunkAt = null;
  state.broadcasterConnectedAt = null;
  state.sourceStalled = false;
  clearBurst();
  state.generation += 1;
  armConnectDeadline();

  broadcastSseEvent("status");

  return {
    ingestToken: cleanToken,
    stream: getPublicState(),
    resumed: false
  };
}

/**
 * The studio's stream again, after its socket was refused (4401): the app restarted, or the grace period
 * ran out. Same stream row and listeners' links, a new token, no new notification (audit P3.3).
 */
async function resumeStreamNow(resumeToken) {
  // Still live (only the socket dropped): the token works as it is.
  if (state.isLive && tokensMatch(resumeToken, state.ingestToken)) {
    return { ingestToken: state.ingestToken, stream: getPublicState(), resumed: true };
  }
  if (state.isLive) {
    throw new LiveStreamError(409, "Another broadcast is live now. Stop it before resuming this one.", "another_stream_live");
  }
  const row = await LiveStream.findOne({ where: { ingest_token_hash: hashToken(resumeToken) }, order: [["id", "DESC"]] });
  const endedAt = row && row.ended_at ? new Date(row.ended_at).getTime() : 0;
  if (
    !row ||
    row.status !== "offline" ||
    !RESUMABLE_END_REASONS.has(row.end_reason) ||
    Date.now() - endedAt > relayTiming.resumeWindowMs
  ) {
    throw new LiveStreamError(410, "This broadcast has ended. Go live again to start a new one.", "stream_ended");
  }

  clearGraceTimer();
  const newToken = crypto.randomBytes(32).toString("hex");
  await row.update({ status: "live", ended_at: null, end_reason: null, ingest_token_hash: hashToken(newToken), updated_at: new Date() });

  state.isLive = true;
  state.streamId = row.id;
  state.title = row.title;
  state.sessionDate = row.session_date || null;
  state.bitrateKbps = ALLOWED_BITRATES.has(Number(row.bitrate_kbps)) ? Number(row.bitrate_kbps) : DEFAULT_BITRATE;
  state.accessMode = row.access_mode === "singers_only" ? "singers_only" : "public";
  state.startedAt = row.started_at ? new Date(row.started_at).toISOString() : new Date().toISOString();
  state.startedByName = row.started_by_name || "Admin";
  state.nowSinging = row.current_bhajan_title
    ? {
        submissionId: row.current_submission_id || null,
        title: row.current_bhajan_title,
        singerName: row.current_singer_name || "",
        masterId: row.current_master_id || null
      }
    : null;
  state.ingestToken = newToken;
  state.broadcasterWs = null;
  state.broadcasterConnected = false;
  state.peakListeners = Number(row.peak_listeners) || 0;
  state.bytesReceived = 0;
  state.lastChunkAt = null;
  state.broadcasterConnectedAt = null;
  state.sourceStalled = false;
  clearBurst();
  state.generation += 1;
  armConnectDeadline();

  broadcastSseEvent("status");
  return { ingestToken: newToken, stream: getPublicState(), resumed: true };
}

function stopStream(options) {
  return serialized(() => stopStreamNow(options));
}

// options: { reason } (stopped, replaced, broadcaster_lost, no_broadcaster), kept on the stream's row.
async function stopStreamNow(options) {
  const reason = (options && typeof options === "object" && options.reason) || "stopped";
  clearGraceTimer();
  clearConnectDeadline();
  state.generation += 1;
  const prevStreamId = state.streamId;
  const prevPeak = state.peakListeners;

  state.isLive = false;
  state.ingestToken = null;
  state.broadcasterConnected = false;
  state.nowSinging = null;
  clearBurst();

  if (state.broadcasterWs) {
    try {
      state.broadcasterWs.close(1000, "Stream ended");
    } catch {
      // ignore ws close error
    }
    state.broadcasterWs = null;
  }

  for (const res of [...audioListeners]) {
    try {
      if (!res.writableEnded) res.end();
    } catch {
      // ignore listener close error
    }
    dropAudioListener(res);
  }

  state.streamId = null;

  if (prevStreamId) {
    try {
      await LiveStream.update(
        {
          status: "offline",
          ended_at: new Date(),
          peak_listeners: prevPeak,
          end_reason: String(reason).slice(0, 30),
          updated_at: new Date()
        },
        { where: { id: prevStreamId } }
      );
    } catch {
      // keep state consistent even if DB write fails during shutdown
    }
  }

  broadcastSseEvent("status");
  return getPublicState();
}

async function updateNowSinging({
  submissionId = null,
  title = null,
  singerName = null,
  masterId = null,
  clear = false
} = {}) {
  if (!state.isLive || !state.streamId) {
    return null;
  }

  const nextNowSinging =
    clear || !title
      ? null
      : {
          submissionId: submissionId ? Number(submissionId) : null,
          title: String(title).trim().slice(0, 140),
          singerName: singerName ? String(singerName).trim().slice(0, 100) : "",
          masterId: masterId ? Number(masterId) : null
        };

  state.nowSinging = nextNowSinging;

  await LiveStream.update(
    {
      current_submission_id: nextNowSinging ? nextNowSinging.submissionId : null,
      current_bhajan_title: nextNowSinging ? nextNowSinging.title : null,
      current_singer_name: nextNowSinging ? nextNowSinging.singerName : null,
      current_master_id: nextNowSinging ? nextNowSinging.masterId : null,
      updated_at: new Date()
    },
    { where: { id: state.streamId } }
  );

  broadcastSseEvent("status");
  return nextNowSinging;
}

function tokensMatch(candidate, active) {
  if (!candidate || !active) return false;
  const bufA = Buffer.from(String(candidate), "utf8");
  const bufB = Buffer.from(String(active), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function checkSourceStall(now = Date.now()) {
  if (!state.isLive || !state.broadcasterConnected) return;
  const lastAudio = Math.max(state.lastChunkAt || 0, state.broadcasterConnectedAt || 0);
  const stalled = now - lastAudio > relayTiming.stallMs;
  if (stalled !== state.sourceStalled) {
    state.sourceStalled = stalled;
    broadcastSseEvent("status");
  }
}

function heartbeatTick() {
  const ws = state.broadcasterWs;
  if (!ws) return;
  if (ws.isAlive === false) {
    try {
      ws.terminate(); // -> "close" (1006) -> reconnect grace period
    } catch {
      // ignore
    }
    return;
  }
  ws.isAlive = false;
  try {
    ws.ping();
  } catch {
    // ignore: the next tick terminates it
  }
}

function stopRelayHealthTimers() {
  clearInterval(heartbeatTimer);
  clearInterval(watchdogTimer);
  heartbeatTimer = null;
  watchdogTimer = null;
}

function startRelayHealthTimers() {
  stopRelayHealthTimers();
  heartbeatTimer = setInterval(heartbeatTick, relayTiming.heartbeatMs);
  watchdogTimer = setInterval(() => checkSourceStall(), relayTiming.watchdogMs);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
  if (watchdogTimer.unref) watchdogTimer.unref();
}

function __setRelayTimingForTest(overrides) {
  Object.assign(relayTiming, overrides || {});
  if (heartbeatTimer || watchdogTimer) startRelayHealthTimers();
}

function __relayTimingForTest() {
  return { ...relayTiming };
}

// options.verifyUpgrade(req) -> Promise<boolean>: besides the stream's token, the upgrade must come
// from an admin's session on this site (audit P2.18: the token alone was a bearer key in a URL).
function attachLiveStreamWebSocket(httpServer, options = {}) {
  if (!httpServer) return null;
  const verifyUpgrade = typeof options.verifyUpgrade === "function" ? options.verifyUpgrade : null;
  if (wssInstance) {
    try {
      wssInstance.close();
    } catch {
      // ignore old wss close error
    }
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 512 * 1024
  });
  wssInstance = wss;
  // An error with no listener is thrown, and the process exits on an uncaught exception (audit P2.7):
  // every socket and the server get one.
  wss.on("error", (err) => console.warn("[LiveStream] WebSocket server error:", err && err.message));

  const upgradeHandler = (req, socket, head) => {
    socket.on("error", () => socket.destroy()); // e.g. the client drops during the handshake

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      socket.destroy();
      return;
    }

    if (parsedUrl.pathname !== "/ws/live-stream/ingest") {
      // Nothing else on this server takes a WebSocket: answer, instead of holding the socket open.
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = parsedUrl.searchParams.get("token") || "";
    // (After the admin check below.) A token that is not the live stream's: the socket is accepted and
    // closed with 4401, so the studio knows to resume rather than retry (audit P3.3).
    const accept = () =>
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (!state.isLive || !tokensMatch(token, state.ingestToken)) {
          ws.on("error", () => {});
          try {
            ws.close(UNKNOWN_STREAM_CLOSE_CODE, "This broadcast is not live on the server");
          } catch {
            ws.terminate();
          }
          return;
        }
        wss.emit("connection", ws, req);
      });
    if (!verifyUpgrade) return accept();
    Promise.resolve()
      .then(() => verifyUpgrade(req))
      .catch(() => false)
      .then((ok) => {
        if (socket.destroyed) return;
        if (ok) return accept();
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
      });
  };

  httpServer.on("upgrade", upgradeHandler);
  startRelayHealthTimers();

  wss.on("connection", (ws) => {
    clearGraceTimer();
    clearConnectDeadline();
    if (state.broadcasterWs && state.broadcasterWs !== ws) {
      try {
        state.broadcasterWs.close(4001, "Superseded by reconnected broadcaster");
      } catch {
        // ignore old broadcaster close
      }
    }

    state.broadcasterWs = ws;
    state.broadcasterConnected = true;
    state.broadcasterConnectedAt = Date.now();
    state.sourceStalled = false;
    ws.isAlive = true;
    // An oversize or malformed frame: ws closes the connection itself (1009 / 1002) and "close" below
    // starts the reconnect grace period. The listener only keeps the error from being thrown.
    ws.on("error", (err) => console.warn("[LiveStream] Broadcaster connection error:", err && err.message));
    ws.on("pong", () => {
      ws.isAlive = true;
    });
    broadcastSseEvent("status");

    ws.on("message", (data, isBinary) => {
      if (!state.isLive || state.broadcasterWs !== ws) return;
      if (isBinary) {
        broadcastAudioChunk(data);
        return;
      }
      try {
        const msg = JSON.parse(String(data));
        if (msg && msg.type === "ping") {
          ws.send(
            JSON.stringify({
              type: "pong",
              isLive: state.isLive,
              listeners: audioListeners.size,
              bytesReceived: state.bytesReceived
            })
          );
        }
      } catch {
        // ignore malformed control message
      }
    });

    const generation = state.generation;
    ws.on("close", (code) => {
      if (state.broadcasterWs !== ws) return;
      state.broadcasterWs = null;
      state.broadcasterConnected = false;

      if (!state.isLive || state.generation !== generation) return;

      if (code === 1000) {
        serialized(async () => {
          if (state.generation === generation && state.isLive) await stopStreamNow({ reason: "stopped" });
        }).catch(() => {});
        return;
      }

      broadcastSseEvent("status");
      clearGraceTimer();
      state.disconnectGraceTimer = setTimeout(() => {
        serialized(async () => {
          if (state.generation === generation && state.isLive && !state.broadcasterConnected) {
            await stopStreamNow({ reason: "broadcaster_lost" });
          }
        }).catch(() => {});
      }, relayTiming.graceMs);
      if (state.disconnectGraceTimer.unref) {
        state.disconnectGraceTimer.unref();
      }
    });
  });

  return wss;
}

function shutdownLiveStream() {
  clearGraceTimer();
  clearConnectDeadline();
  stopRelayHealthTimers();
  state.sourceStalled = false;
  state.isLive = false;
  state.ingestToken = null;
  state.broadcasterConnected = false;

  if (state.broadcasterWs) {
    try {
      state.broadcasterWs.terminate();
    } catch {
      // ignore
    }
    state.broadcasterWs = null;
  }

  for (const res of [...audioListeners]) {
    try {
      res.end();
    } catch {
      // ignore
    }
    dropAudioListener(res);
  }

  for (const res of [...sseClients]) {
    try {
      res.end();
    } catch {
      // ignore
    }
    dropSseClient(res);
  }
  if (statusTimer) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  clearBurst();

  if (wssInstance) {
    try {
      wssInstance.close();
    } catch {
      // ignore
    }
    wssInstance = null;
  }
}

module.exports = {
  LISTENER_CAPS,
  canAccept,
  LiveStreamError,
  UNKNOWN_STREAM_CLOSE_CODE,
  ALLOWED_BITRATES,
  DEFAULT_PRESETS,
  findMpegSyncOffset,
  attachLiveStreamWebSocket,
  startStream,
  stopStream,
  updateNowSinging,
  getPublicState,
  addAudioListener,
  addSseClient,
  broadcastAudioChunk,
  whenAudioFlows,
  checkSourceStall,
  shutdownLiveStream,
  __setRelayTimingForTest,
  __relayTimingForTest
};
