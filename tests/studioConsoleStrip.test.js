// Phase 2b: the DAW starts from the exact live console strips.
//  - console_eq reproduces the live native filters (Web Audio formulas, incl. HPF/LPF Q in dB)
//  - console_dynamics runs the same strip processor as the live worklet
//  - mapLiveChannelToStrip / mapLiveMasterToStrip are the one mapping used by live graph and DAW import
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const H = require("./helpers/workletHarness");
const Dsp = require("../public/js/live-stream-dsp");

const DSP = path.join(__dirname, "../public/js/live-stream-dsp.js");
const WORKLET = path.join(__dirname, "../public/js/live-stream-worklet.js");

const LIVE_VOCAL = {
  trimDb: 0, polarity: false, hpf: 95, hpfSlope: 24, lpf: 16000, low: -2, mid: 3, midFreq: 2800, midQ: 1.4, high: 2.5,
  gate: true, gateThreshDb: -48, gateRangeDb: -16, gateHoldMs: 110,
  deesser: 5, deessFreq: 7200, deessQ: 2.6, deessThreshDb: -30, deessWideband: false,
  comp: true, compThreshDb: -20, compRatio: 4, compAttackMs: 6, compReleaseMs: 140, compMakeupDb: 2.5,
  gain: 118, pan: -10
};

function maxAbsDiff(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

test("Web Audio biquad formulas: HPF/LPF Q is in dB, shelves use S=1, peaking uses linear Q", () => {
  const fs = 48000;
  // 2nd-order HPF/LPF magnitude at f0 equals the linear Q -> Q.value 0.707 (dB) gives +0.707 dB.
  const hp = Dsp.webAudioBiquadCoeffs("highpass", 100, 0.707, 0, fs);
  assert.ok(Math.abs(Dsp.evalBiquadCoeffDb(hp, 100, fs) - 0.707) < 0.01);
  const lp = Dsp.webAudioBiquadCoeffs("lowpass", 8000, 0.707, 0, fs);
  assert.ok(Math.abs(Dsp.evalBiquadCoeffDb(lp, 8000, fs) - 0.707) < 0.01);
  const pk = Dsp.webAudioBiquadCoeffs("peaking", 2800, 1.4, 3, fs);
  assert.ok(Math.abs(Dsp.evalBiquadCoeffDb(pk, 2800, fs) - 3) < 0.01);
  const ls = Dsp.webAudioBiquadCoeffs("lowshelf", 220, 1, 6, fs);
  assert.ok(Math.abs(Dsp.evalBiquadCoeffDb(ls, 20, fs) - 6) < 0.1);
  assert.ok(Math.abs(Dsp.evalBiquadCoeffDb(ls, 220, fs) - 3) < 0.05, "S=1 shelf is half gain at f0");
  // Off-filters are exact identities (HPF at 0 Hz, LPF at Nyquist).
  assert.deepEqual(Dsp.webAudioBiquadCoeffs("lowpass", 24000, 0.707, 0, fs), { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 });
  assert.deepEqual(Dsp.webAudioBiquadCoeffs("highpass", 0, 0.707, 0, fs), { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 });
});

test("shared mapping reproduces the live graph values (defaults and custom settings)", () => {
  const v = Dsp.mapLiveChannelToStrip("vocal", {});
  assert.equal(v.eq.hpfHz, 85);
  assert.equal(v.eq.hpf2Hz, 10, "12 dB/oct slope keeps the 2nd stage parked at 10 Hz like the live node");
  assert.equal(v.eq.lpfHz, 20000);
  assert.deepEqual([v.eq.b1Type, v.eq.b1Freq, v.eq.b2Freq, v.eq.b2Q, v.eq.b3Freq], [1, 220, 3200, 1.1, 9000]);
  assert.equal(v.dynamics.compEnabled, true);
  assert.deepEqual(
    [v.dynamics.compThresholdDb, v.dynamics.compRatio, v.dynamics.compMakeupDb, v.dynamics.compScHpfHz],
    [-18, 3.5, 1.5, 80]
  );
  assert.equal(v.gainPct, 112);

  const i = Dsp.mapLiveChannelToStrip("inst", {});
  assert.deepEqual([i.eq.hpfHz, i.eq.b1Freq, i.eq.b2Freq, i.eq.b2Q, i.eq.b3Freq], [45, 90, 450, 1, 4500]);
  assert.equal(i.dynamics.compEnabled, false);
  assert.equal(i.dynamics.deessEnabled, false);
  assert.deepEqual([i.dynamics.gateThresholdDb, i.dynamics.gateHoldMs, i.dynamics.compScHpfHz], [-54, 140, 45]);

  const c = Dsp.mapLiveChannelToStrip("vocal", LIVE_VOCAL);
  assert.deepEqual([c.eq.hpfHz, c.eq.hpf2Hz, c.eq.lpfHz], [95, 95, 16000]);
  assert.deepEqual([c.eq.b1Gain, c.eq.b2Gain, c.eq.b2Freq, c.eq.b2Q, c.eq.b3Gain], [-2, 3, 2800, 1.4, 2.5]);
  assert.deepEqual(
    [c.dynamics.gateThresholdDb, c.dynamics.deessReductionDb, c.dynamics.deessFreqHz, c.dynamics.compRatio],
    [-48, 5, 7200, 4]
  );
  assert.deepEqual([c.gainPct, c.pan], [118, -10]);

  const bypassed = Dsp.mapLiveChannelToStrip("vocal", { ...LIVE_VOCAL, eqBypass: true });
  assert.deepEqual([bypassed.eq.hpfHz, bypassed.eq.lpfHz, bypassed.eq.b2Gain], [10, 22000, 0]);

  const m = Dsp.mapLiveMasterToStrip({ b80: 1, b250: -2, b1k: 0.5, b3k5: 1.5, b10k: 2, glueComp: true, limiter: true });
  assert.deepEqual([m.eq.b1Freq, m.eq.b2Q, m.eq.b3Q, m.eq.b4Q, m.eq.b5Freq], [80, 1, 0.9, 1.1, 10000]);
  assert.deepEqual([m.dynamics.compEnabled, m.dynamics.compThresholdDb, m.dynamics.limEnabled], [true, -14, true]);
  assert.equal(Dsp.mapLiveMasterToStrip({ b80: 4, bypass: true }).eq.b1Gain, 0);
});

test("DAW-imported vocal strip renders bit-identical to the live strip processor", () => {
  const strip = Dsp.mapLiveChannelToStrip("vocal", LIVE_VOCAL);
  const sig = H.makeTestSignal(48000, 2);

  // Live: worklet receives exactly what the studio posts.
  const { registered } = H.loadWorkletScope([DSP, WORKLET], 48000);
  const live = new registered["bp-pro-dsp"]();
  H.sendParams(live, strip.dynamics);
  const eqd = Dsp.processConsoleEqOffline(sig.L, sig.R, strip.eq, 48000);
  const liveOut = H.runProcessorBlocks(live, eqd.left, eqd.right);

  // DAW: console_eq + console_dynamics slots built by the import helper.
  const slots = Dsp.liveStripToConsoleSlots(strip);
  const rack = [
    Dsp.createDefaultFxSlot("console_eq", { params: slots.eqParams }),
    Dsp.createDefaultFxSlot("console_dynamics", { params: slots.dynamicsParams })
  ];
  const daw = Dsp.processFxRackOffline(sig.L, sig.R, rack, 48000);
  assert.equal(H.hashFloat32(daw.left, daw.right), H.hashFloat32(liveOut.outL, liveOut.outR));
});

test("trim and polarity applied at the dynamics input equal the live pre-EQ trim (linear, commutes)", () => {
  const strip = Dsp.mapLiveChannelToStrip("vocal", { ...LIVE_VOCAL, trimDb: 4.5 });
  const sig = H.makeTestSignal(48000, 1);
  const trimGain = Math.pow(10, 4.5 / 20);
  const preL = sig.L.map((x) => x * trimGain);
  const preR = sig.R.map((x) => x * trimGain);
  const liveEq = Dsp.processConsoleEqOffline(preL, preR, strip.eq, 48000);
  const liveOut = Dsp.processStripDynamicsOffline(liveEq.left, liveEq.right, strip.dynamics, 48000);

  const slots = Dsp.liveStripToConsoleSlots(strip);
  assert.equal(slots.dynamicsParams.trimDb, 4.5);
  const daw = Dsp.processFxRackOffline(sig.L, sig.R, [
    Dsp.createDefaultFxSlot("console_eq", { params: slots.eqParams }),
    Dsp.createDefaultFxSlot("console_dynamics", { params: slots.dynamicsParams })
  ], 48000);
  assert.ok(maxAbsDiff(daw.left, liveOut.left) < 2e-5, "within float rounding (-94 dBFS)");
  assert.ok(maxAbsDiff(daw.right, liveOut.right) < 2e-5);
});

test("chunked master processing of console strips is continuous and matches one-shot render", () => {
  const ms = Dsp.mapLiveMasterToStrip({ b80: 1.5, b3k5: 2, b10k: 1, glueComp: true, limiter: true });
  const slots = Dsp.liveStripToConsoleSlots({ eq: ms.eq, dynamics: ms.dynamics });
  const rack = [
    Dsp.createDefaultFxSlot("console_eq", { params: slots.eqParams }),
    Dsp.createDefaultFxSlot("console_dynamics", { params: slots.dynamicsParams })
  ];
  const sig = H.makeTestSignal(48000, 1.5);
  const oneShot = Dsp.processFxRackOffline(sig.L, sig.R, rack, 48000);

  const proc = Dsp.createStatefulMasterProcessor({ masterRack: rack, sampleRate: 48000 });
  const outL = new Float32Array(sig.n);
  const outR = new Float32Array(sig.n);
  for (let off = 0; off < sig.n; off += 4096) {
    const end = Math.min(sig.n, off + 4096);
    const r = proc.processChunk(sig.L.slice(off, end), sig.R.slice(off, end));
    outL.set(r.left, off);
    outR.set(r.right, off);
  }
  assert.ok(maxAbsDiff(outL, oneShot.left) < 1e-6);
  assert.ok(maxAbsDiff(outR, oneShot.right) < 1e-6);
  assert.equal(Dsp.getFxRackLatencySamples(rack, 48000), 72, "limiter look-ahead reported for delay compensation");
});

test("preview node chain: console_eq builds native filters; console_dynamics passes through without the worklet", () => {
  const made = { biquads: 0, worklets: 0 };
  const param = () => ({ value: 0, setTargetAtTime(v) { this.value = v; } });
  const node = (extra = {}) => Object.assign({ connect(n) { return n; } }, extra);
  const ctx = {
    sampleRate: 48000,
    currentTime: 0,
    createGain: () => node({ gain: param() }),
    createBiquadFilter: () => {
      made.biquads += 1;
      return node({ type: "peaking", frequency: param(), Q: param(), gain: param() });
    }
  };
  const strip = Dsp.mapLiveChannelToStrip("vocal", LIVE_VOCAL);
  const slots = Dsp.liveStripToConsoleSlots(strip);
  const chain = Dsp.buildModularFxChain(ctx, [
    Dsp.createDefaultFxSlot("console_eq", { id: "e", params: slots.eqParams }),
    Dsp.createDefaultFxSlot("console_dynamics", { id: "d", params: slots.dynamicsParams })
  ]);
  assert.equal(made.biquads, 8, "HPF, HPF2, LPF + 5 bands");
  assert.ok(chain.slots.get("e") && chain.slots.get("d"));
  assert.equal(made.worklets, 0);
});
