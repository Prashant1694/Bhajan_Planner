// Runs AudioWorklet processor files in Node by emulating AudioWorkletGlobalScope (registerProcessor,
// AudioWorkletProcessor with a MessagePort-like `port`, sampleRate). Files are evaluated in order in one
// shared global scope, like successive audioWorklet.addModule() calls.
const fs = require("node:fs");
const vm = require("node:vm");
const crypto = require("node:crypto");

function loadWorkletScope(files, sampleRate = 48000) {
  const registered = {};
  const ctx = { sampleRate, currentFrame: 0, currentTime: 0, console };
  ctx.globalThis = ctx;
  ctx.registerProcessor = (name, cls) => {
    registered[name] = cls;
  };
  vm.createContext(ctx);
  vm.runInContext(
    `class AudioWorkletProcessor {
       constructor() {
         const sent = [];
         this.port = { sent, onmessage: null, postMessage(m) { sent.push(m); } };
       }
     }
     globalThis.AudioWorkletProcessor = AudioWorkletProcessor;`,
    ctx
  );
  for (const file of files) {
    vm.runInContext(fs.readFileSync(file, "utf8"), ctx, { filename: file });
  }
  return { registered, scope: ctx };
}

function sendParams(proc, params) {
  proc.port.onmessage({ data: { type: "params", params } });
}

// Deterministic 2-channel test programme: vocal-like tone with sibilant bursts, quiet gaps for the gate,
// loud peaks for the compressor/limiter. Same every run.
function makeTestSignal(sampleRate, seconds) {
  const n = Math.round(sampleRate * seconds);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff - 0.5;
  };
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const phrase = Math.floor(t * 2) % 4; // 0.5 s sections: loud, sibilant, silent-ish, peak
    let v = 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.12 * Math.sin(2 * Math.PI * 660 * t);
    if (phrase === 1) v = 0.15 * Math.sin(2 * Math.PI * 220 * t) + 0.35 * rand() * Math.sin(2 * Math.PI * 7000 * t);
    if (phrase === 2) v = 0.002 * rand();
    if (phrase === 3) v = 0.95 * Math.sin(2 * Math.PI * 110 * t) + 0.2 * rand();
    L[i] = v;
    R[i] = 0.8 * v + 0.05 * rand();
  }
  return { L, R, n };
}

function runProcessorBlocks(proc, L, R, block = 128) {
  const outL = new Float32Array(L.length);
  const outR = new Float32Array(R.length);
  for (let off = 0; off < L.length; off += block) {
    const len = Math.min(block, L.length - off);
    const inputs = [[L.subarray(off, off + len), R.subarray(off, off + len)]];
    const outputs = [[new Float32Array(len), new Float32Array(len)]];
    proc.process(inputs, outputs, {});
    outL.set(outputs[0][0], off);
    outR.set(outputs[0][1], off);
  }
  return { outL, outR };
}

function hashFloat32(...arrays) {
  const h = crypto.createHash("sha256");
  for (const a of arrays) h.update(Buffer.from(a.buffer, a.byteOffset, a.byteLength));
  return h.digest("hex");
}

// Full strip settings exercising every stage of the dynamics processor.
const STRIP_PARAMS_A = {
  polarityInvert: false,
  trimDb: 2,
  gateEnabled: true,
  gateThresholdDb: -40,
  gateHysteresisDb: 4,
  gateAttackMs: 3,
  gateHoldMs: 60,
  gateReleaseMs: 180,
  gateRangeDb: -24,
  gateScHpfHz: 90,
  deessEnabled: true,
  deessFreqHz: 6800,
  deessQ: 2.8,
  deessThresholdDb: -30,
  deessReductionDb: 6,
  deessWideband: false,
  compEnabled: true,
  compThresholdDb: -20,
  compRatio: 4,
  compKneeDb: 8,
  compAttackMs: 6,
  compReleaseMs: 150,
  compMakeupDb: 3,
  compPeakMode: false,
  compScHpfHz: 70,
  limEnabled: true,
  limCeilingDb: -1,
  limLookaheadMs: 1.5,
  limReleaseMs: 80
};
const STRIP_PARAMS_B = { ...STRIP_PARAMS_A, deessWideband: true, compPeakMode: true, polarityInvert: true, compRatio: 8 };

module.exports = {
  loadWorkletScope,
  sendParams,
  makeTestSignal,
  runProcessorBlocks,
  hashFloat32,
  STRIP_PARAMS_A,
  STRIP_PARAMS_B
};
