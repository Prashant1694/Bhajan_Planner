// FX core (public/js/live-stream-fx-core.js): the stateful block processors the mixer runs for preview
// and export. They must reproduce the existing offline functions exactly, give the same result whatever
// the block size, and the new pieces (FFT convolver, causal limiter, HQ saturation, sidechain, leveler)
// must do what they claim.
const test = require("node:test");
const assert = require("node:assert/strict");
const { speedFloor } = require("./helpers/bench");
const Dsp = require("../public/js/live-stream-dsp");
const Fx = require("../public/js/live-stream-fx-core");

const SR = 48000;

function noise(n, seed, amp = 0.3) {
  const a = new Float32Array(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i += 1) {
    x = (x * 1664525 + 1013904223) >>> 0;
    a[i] = (x / 4294967296 - 0.5) * 2 * amp;
  }
  return a;
}
// Programme-like material: tones, a slow swell, sibilant-band bursts and noise.
function programme(n, seed) {
  const a = noise(n, seed, 0.04);
  for (let i = 0; i < n; i += 1) {
    const t = i / SR;
    const swell = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.7 * t + seed);
    a[i] += 0.35 * swell * Math.sin(2 * Math.PI * 220 * t) + 0.2 * Math.sin(2 * Math.PI * 1310 * t + seed) * (t % 0.5 < 0.2 ? 1 : 0.1);
    if (t % 0.8 < 0.06) a[i] += 0.25 * Math.sin(2 * Math.PI * 6800 * t);
  }
  return a;
}
const maxDiff = (a, b, from = 0, to = a.length) => {
  let m = 0;
  for (let i = from; i < to; i += 1) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};
const rmsDb = (a, from = 0, to = a.length) => {
  let s = 0;
  for (let i = from; i < to; i += 1) s += a[i] * a[i];
  return 10 * Math.log10(s / (to - from) + 1e-30);
};

const EXACT_TYPES = ["eq", "filter", "compressor", "gate", "deesser", "delay", "saturation", "stereo_width", "console_eq", "console_dynamics"];

test("ported effects are bit-identical to the offline functions, in any block size, stereo and mono", () => {
  const n = SR * 2;
  const L = programme(n, 1);
  const R = programme(n, 2);
  for (const type of EXACT_TYPES) {
    const slot = Dsp.createDefaultFxSlot(type, type === "eq" ? { b250: -3, b3k5: 4, hpfHz: 80 } : type === "gate" ? { thresholdDb: -30 } : {});
    const ref = Dsp.processFxSlotOffline(L, R, slot, SR);
    for (const bs of [64, 1000, n]) {
      const got = Fx.processSlotOffline(L, R, slot, SR, bs);
      assert.equal(maxDiff(got.left, ref.left), 0, `${type} L, block ${bs}`);
      assert.equal(maxDiff(got.right, ref.right), 0, `${type} R, block ${bs}`);
    }
    const refMono = Dsp.processFxSlotOffline(L, null, slot, SR);
    const gotMono = Fx.processSlotOffline(L, null, slot, SR, 512);
    assert.equal(maxDiff(gotMono.left, refMono.left), 0, `${type} mono`);
    assert.equal(gotMono.right, null);
  }
});

test("wet/dry mix matches the offline slot mix", () => {
  const n = SR;
  const L = programme(n, 3);
  const R = programme(n, 4);
  const slot = Dsp.createDefaultFxSlot("compressor", { threshold: -30, ratio: 6, wetDry: 40 });
  const ref = Dsp.processFxSlotOffline(L, R, slot, SR);
  const got = Fx.processSlotOffline(L, R, slot, SR, 256);
  assert.ok(maxDiff(got.left, ref.left) < 1e-6);
});

test("FFT: forward then inverse returns the input", () => {
  const fft = Fx.getFft(1024);
  const src = noise(1024, 9);
  const re = Float64Array.from(src);
  const im = new Float64Array(1024);
  fft.forward(re, im);
  fft.inverse(re, im);
  assert.ok(maxDiff(re, src) < 1e-12);
});

test("partitioned convolver equals direct convolution across all partition levels, with no latency", () => {
  const ir = noise(40000, 5, 0.05); // spans the direct head and the 256 / 2048 / 16384 levels
  const x = noise(60000, 6, 0.5);
  const conv = Fx.createConvolver(ir);
  const y = new Float64Array(x.length);
  for (let off = 0; off < x.length; off += 777) {
    const len = Math.min(777, x.length - off);
    conv.process(x.subarray(off, off + len), y.subarray(off, off + len), len);
  }
  for (const n of [0, 1, 255, 256, 257, 2047, 2048, 5000, 16383, 16384, 16385, 33000, 45678, 59999]) {
    let ref = 0;
    for (let k = 0; k <= Math.min(n, ir.length - 1); k += 1) ref += ir[k] * x[n - k];
    assert.ok(Math.abs(y[n] - ref) < 1e-9, `sample ${n}: ${y[n]} vs ${ref}`);
  }
});

test("stereo convolver: each channel equals its own direct convolution; block size and in-place do not matter", () => {
  const direct = (ir, x, n) => {
    let s = 0;
    for (let k = 0; k <= Math.min(n, ir.length - 1); k += 1) s += ir[k] * x[n - k];
    return s;
  };
  const run = (irL, irR, xL, xR, block, inPlace) => {
    const c = Fx.createStereoConvolver(irL, irR);
    const yL = Float64Array.from(xL);
    const yR = Float64Array.from(xR);
    const oL = inPlace ? yL : new Float64Array(xL.length);
    const oR = inPlace ? yR : new Float64Array(xR.length);
    for (let off = 0; off < xL.length; off += block) {
      const len = Math.min(block, xL.length - off);
      c.process(yL.subarray(off, off + len), yR.subarray(off, off + len), oL.subarray(off, off + len), oR.subarray(off, off + len), len);
    }
    return [oL, oR, c];
  };
  // impulse responses spanning the direct head and every FFT level (64 / 512 / 4096 / 32768)
  const irL = noise(40000, 21, 0.05);
  const irR = noise(35000, 22, 0.04);
  const xL = noise(52000, 23, 0.5);
  const xR = noise(52000, 24, 0.4);
  const [a, b] = run(irL, irR, xL, xR, 777, false);
  for (const n of [0, 1, 63, 64, 65, 511, 512, 513, 4095, 4096, 4097, 32767, 32768, 32769, 40000, 51999]) {
    assert.ok(Math.abs(a[n] - direct(irL, xL, n)) < 1e-9, `left ${n}`);
    assert.ok(Math.abs(b[n] - direct(irR, xR, n)) < 1e-9, `right ${n}`);
  }
  for (const block of [1, 63, 64, 65, 4096, 52000]) {
    const [c, d] = run(irL, irR, xL, xR, block, block === 65);
    assert.deepEqual([maxDiff(c, a), maxDiff(d, b)], [0, 0], `block ${block}${block === 65 ? " (in place)" : ""} gives the same samples`);
  }
  // short impulses: only the direct head, the head plus a few FFT taps
  for (const len of [1, 30, 64, 65, 600]) {
    const hL = noise(len, 30 + len, 0.3);
    const hR = noise(Math.max(1, len - 1), 40 + len, 0.3);
    const [c, d] = run(hL, hR, xL.subarray(0, 3000), xR.subarray(0, 3000), 100, false);
    for (const n of [0, len - 1, len, 700, 2999]) {
      assert.ok(Math.abs(c[n] - direct(hL, xL, n)) < 1e-9 && Math.abs(d[n] - direct(hR, xR, n)) < 1e-9, `length ${len}, sample ${n}`);
    }
  }
  // reset: the same output as a new convolver
  const [, , conv] = run(irL, irR, xL, xR, 512, false);
  conv.reset();
  const again = new Float64Array(5000);
  const againR = new Float64Array(5000);
  conv.process(xL.subarray(0, 5000), xR.subarray(0, 5000), again, againR, 5000);
  assert.equal(maxDiff(again, a.subarray(0, 5000)), 0);
});

test("reverb: same sound as the offline convolution, far faster, block-size independent", () => {
  const n = 12000;
  const L = programme(n, 7);
  const R = programme(n, 8);
  const slot = Dsp.createDefaultFxSlot("reverb", { decay: 0.4, wet: 30, preDelayMs: 4 });
  const ref = Dsp.processFxSlotOffline(L, R, slot, SR);
  const a = Fx.processSlotOffline(L, R, slot, SR, 128);
  const b = Fx.processSlotOffline(L, R, slot, SR, 4096);
  assert.ok(maxDiff(a.left, ref.left) < 1e-5 && maxDiff(a.right, ref.right) < 1e-5, `diff ${maxDiff(a.left, ref.left)}`);
  assert.ok(maxDiff(a.left, b.left) < 1e-9, "block size does not change the result");

  // speed: 10 s of stereo through a 1.5 s hall must run well above realtime (the direct form took 106 s)
  const big = Dsp.createDefaultFxSlot("reverb", {});
  const proc = Fx.createSlotProcessor(big, SR);
  const bl = Float64Array.from(programme(SR * 10, 11));
  const br = Float64Array.from(programme(SR * 10, 12));
  const t0 = process.hrtime.bigint();
  for (let off = 0; off < bl.length; off += 512) proc.process(bl.subarray(off, off + 512), br.subarray(off, off + 512), Math.min(512, bl.length - off));
  const sec = Number(process.hrtime.bigint() - t0) / 1e9;
  speedFloor(sec < 5, `10 s of reverb took ${sec.toFixed(2)} s`);
});

test("linear-phase EQ: the FIR result, delayed by its reported 256 samples", () => {
  const n = SR;
  const L = programme(n, 13);
  const slot = Dsp.createDefaultFxSlot("eq", { linearPhase: 1, b250: -4, b3k5: 3, hpfHz: 60 });
  const ref = Dsp.processFxSlotOffline(L, null, slot, SR); // zero-latency (compensated) reference
  const got = Fx.processSlotOffline(L, null, slot, SR, 300);
  assert.equal(got.latency, 256);
  let m = 0;
  for (let i = 2000; i < n - 2000; i += 1) m = Math.max(m, Math.abs(got.left[i + 256] - ref.left[i]));
  assert.ok(m < 1e-6, `max diff ${m}`);
});

test("limiter: true peak never exceeds the ceiling, quiet audio passes untouched (only delayed)", () => {
  const n = SR * 3;
  const L = programme(n, 14);
  const R = programme(n, 15);
  for (let i = 0; i < n; i += 1) { L[i] *= 3.2; R[i] *= 2.9; } // far over full scale
  const slot = Dsp.createDefaultFxSlot("limiter", { ceilingDb: -1, thresholdDb: -1, lookaheadMs: 2.5 });
  for (const bs of [128, 5000]) {
    const out = Fx.processSlotOffline(L, R, slot, SR, bs);
    assert.equal(out.latency, 126);
    const tp = Dsp.measureTruePeakDb(out.left, out.right);
    assert.ok(tp <= -1 + 0.05, `true peak ${tp.toFixed(2)} dBTP (block ${bs})`);
    assert.ok(tp > -3, "and it is not simply turned down");
    let maxStep = 0;
    for (let i = 1; i < n; i += 1) maxStep = Math.max(maxStep, Math.abs(out.left[i] - out.left[i - 1]));
    assert.ok(maxStep < 1.2, "no clicks");
  }
  const quiet = noise(SR, 16, 0.2);
  const q = Fx.processSlotOffline(quiet, null, slot, SR, 256);
  let m = 0;
  for (let i = 0; i < SR - 126; i += 1) m = Math.max(m, Math.abs(q.left[i + 126] - quiet[i]));
  assert.ok(m < 1e-7, "below the ceiling the limiter is a pure delay");
});

test("high-quality saturation: aliasing far below the classic mode; reports its 32-sample latency", () => {
  const n = 1 << 15;
  const tone = new Float32Array(n);
  const f0 = (9001 * SR) / n; // on an FFT bin, ~13.2 kHz: its harmonics fold back into the audio band
  for (let i = 0; i < n; i += 1) tone[i] = 0.9 * Math.sin((2 * Math.PI * f0 * i) / SR);
  const aliasDb = (hq) => {
    const slot = Dsp.createDefaultFxSlot("saturation", { drive: 80, mix: 100, toneHz: 20000, autoGain: 1 });
    slot.params.hq = hq;
    const out = Fx.processSlotOffline(tone, null, slot, SR, 512).left;
    const fft = Fx.getFft(n);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < n; i += 1) re[i] = out[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
    fft.forward(re, im);
    let fund = 0;
    let alias = 0;
    for (let k = 20; k < n / 2; k += 1) {
      const p = re[k] * re[k] + im[k] * im[k];
      if (Math.abs(k - 9001) <= 3) fund += p;
      else alias += p; // everything else below Nyquist is distortion folded back (harmonics are > 24 kHz)
    }
    return 10 * Math.log10(alias / fund);
  };
  const classic = aliasDb(0);
  const hq = aliasDb(1);
  assert.ok(hq < classic - 25, `aliasing: classic ${classic.toFixed(1)} dB, HQ ${hq.toFixed(1)} dB`);
  assert.equal(Fx.slotLatency({ type: "saturation", params: { hq: 1 } }, SR), 32);
});

test("sidechain: a compressor keyed from another signal ducks its input only while the key is loud", () => {
  const n = SR * 2;
  const pad = new Float64Array(n);
  const key = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    pad[i] = 0.1 * Math.sin((2 * Math.PI * 300 * i) / SR);
    key[i] = i > SR ? 0.7 * Math.sin((2 * Math.PI * 180 * i) / SR) : 0;
  }
  const slot = Dsp.createDefaultFxSlot("compressor", { threshold: -30, ratio: 8, attackMs: 5, releaseMs: 80 });
  const proc = Fx.createSlotProcessor(slot, SR);
  assert.equal(proc.sidechain, true);
  const out = Float64Array.from(pad);
  for (let off = 0; off < n; off += 256) proc.process(out.subarray(off, off + 256), null, 256, { L: key.subarray(off, off + 256), R: null });
  const before = rmsDb(out, SR * 0.5, SR * 0.9);
  const during = rmsDb(out, SR * 1.5, SR * 1.9);
  assert.ok(Math.abs(before - rmsDb(pad, SR * 0.5, SR * 0.9)) < 0.1, "untouched while the key is silent");
  assert.ok(during < before - 8, `ducked by ${(before - during).toFixed(1)} dB while the key plays`);
});

test("loudness leveler: brings quiet and loud programme to the target, holds its gain through gaps", () => {
  const lufs = (a, from, to) => Dsp.analyzeLoudnessFull(a.subarray(from, to), a.subarray(from, to), SR).integratedLufs;
  const n = SR * 30;
  const src = programme(n, 21);
  const inLufs = lufs(src, 0, n);
  for (const offsetDb of [-28 - inLufs, -6 - inLufs]) { // one far below the target, one above it
    const L = Float64Array.from(src, (v) => v * Math.pow(10, offsetDb / 20));
    const R = Float64Array.from(L);
    const proc = Fx.createSlotProcessor({ id: "lv", type: "loudness_leveler", params: { targetLufs: -16 }, wetDry: 100 }, SR);
    for (let off = 0; off < n; off += 480) proc.process(L.subarray(off, off + 480), R.subarray(off, off + 480), 480);
    const settled = lufs(Float32Array.from(L), SR * 18, n);
    assert.ok(Math.abs(settled + 16) < 1.5, `settled at ${settled.toFixed(1)} LUFS from ${(inLufs + offsetDb).toFixed(1)}`);
  }
  // gap: 10 s of programme at -30 LUFS, 8 s of near-silence, programme again: the gain must not climb
  const g = new Float64Array(SR * 26);
  const quiet = Math.pow(10, (-30 - inLufs) / 20);
  for (let i = 0; i < g.length; i += 1) {
    const t = i / SR;
    g[i] = t > 10 && t < 18 ? src[i] * quiet * 0.003 : src[i] * quiet;
  }
  const proc = Fx.createSlotProcessor({ id: "lv2", type: "loudness_leveler", params: { targetLufs: -16 }, wetDry: 100 }, SR);
  let gainBeforeGap = 0;
  let gainAfterGap = 0;
  for (let off = 0; off < g.length; off += 480) {
    proc.process(g.subarray(off, off + 480), null, 480);
    if (off === SR * 10 - 480) gainBeforeGap = proc.meter.gainDb;
    if (off === SR * 18 - 480) gainAfterGap = proc.meter.gainDb;
  }
  assert.ok(gainBeforeGap > 8, `it had turned the quiet programme up (${gainBeforeGap.toFixed(1)} dB)`);
  assert.ok(Math.abs(gainAfterGap - gainBeforeGap) < 0.5, `gain held through the gap (${gainBeforeGap.toFixed(1)} -> ${gainAfterGap.toFixed(1)} dB)`);
});

test("every processor is block-size independent and reports a latency", () => {
  const n = SR;
  const L = programme(n, 31);
  const R = programme(n, 32);
  for (const type of Fx.types()) {
    const slot = type === "loudness_leveler"
      ? { id: "x", type, params: {}, wetDry: 100, enabled: true }
      : Dsp.createDefaultFxSlot(type, {});
    const a = Fx.processSlotOffline(L, R, slot, SR, 96);
    const b = Fx.processSlotOffline(L, R, slot, SR, 7000);
    assert.ok(maxDiff(a.left, b.left) < 1e-6 && maxDiff(a.right, b.right) < 1e-6, `${type}: ${maxDiff(a.left, b.left)}`);
    assert.equal(a.latency, Fx.slotLatency(slot, SR), `${type} latency`);
  }
});
