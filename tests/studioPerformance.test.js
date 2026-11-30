// Phase 9: faster export stages, same sound. The table-driven sinc resampler gives the samples of the
// former per-sample formula (to rounding), and loose speed floors keep the gains from slipping back (the
// measured figures on the studio laptop are several times these floors).
const test = require("node:test");
const assert = require("node:assert/strict");
const { BENCH } = require("./helpers/bench");
const WavUtils = require("../public/js/live-stream-wav-utils");
const Fx = require("../public/js/live-stream-fx-core");

// The resampler as it was before Phase 9: weights from cosines and a sine for every tap of every output.
function oldResample(input, srcRate, dstRate) {
  const ratio = dstRate / srcRate;
  const outLen = Math.max(1, Math.round(input.length * ratio));
  const out = new Float32Array(outLen);
  const halfTaps = 16;
  const cutoff = Math.min(1, ratio) * 0.92;
  const inLen = input.length;
  for (let i = 0; i < outLen; i++) {
    const srcPos = i / ratio;
    const center = Math.floor(srcPos);
    let acc = 0;
    let wSum = 0;
    for (let k = -halfTaps + 1; k <= halfTaps; k++) {
      const idx = center + k;
      if (idx < 0 || idx >= inLen) continue;
      const x = srcPos - idx;
      const normX = (k - (srcPos - center) + halfTaps) / (2 * halfTaps);
      const win = 0.42 - 0.5 * Math.cos(2 * Math.PI * normX) + 0.08 * Math.cos(4 * Math.PI * normX);
      const arg = Math.PI * cutoff * x;
      const sinc = Math.abs(arg) < 1e-6 ? 1 : Math.sin(arg) / arg;
      const w = win * sinc * cutoff;
      acc += input[idx] * w;
      wSum += w;
    }
    out[i] = wSum > 1e-6 ? acc / wSum : 0;
  }
  return out;
}

function signal(n, seed) {
  const a = new Float32Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    a[i] = 0.4 * Math.sin(i * 0.05) + 0.3 * Math.sin(i * 0.31 + 1) + 0.1 * (x / 4294967296 - 0.5);
  }
  return a;
}

test("the table-driven resampler gives the former resampler's samples (to rounding), at every rate pair", () => {
  const x = signal(30000, 5);
  for (const [from, to] of [[48000, 44100], [44100, 48000], [48000, 32000], [48000 * 1.0594630943592953, 48000]]) {
    const a = WavUtils.resampleFloat32Sinc(x, from, to);
    const b = oldResample(x, from, to);
    assert.equal(a.length, b.length);
    let d = 0;
    for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - b[i]));
    assert.ok(d < 2e-6, `${from} -> ${to}: max difference ${d}`);
  }
});

// A benchmark only: `npm run bench` (audit P8.2).
test("speed floors: 44.1 kHz conversion and the stereo reverb convolver", { skip: !BENCH && "a benchmark: npm run bench" }, () => {
  const SR = 48000;
  const sec = 10;
  const x = signal(SR * sec, 9);
  let t = process.hrtime.bigint();
  WavUtils.resampleFloat32Sinc(x, SR, 44100);
  const resampleRt = sec / (Number(process.hrtime.bigint() - t) / 1e9);
  assert.ok(resampleRt > 60, `44.1 kHz conversion at ${resampleRt.toFixed(0)}x realtime (was 17x)`);

  const ir = new Float32Array(Math.round(1.4 * SR)).map((_, i) => Math.exp(-i / 15000) * Math.sin(i * 0.7));
  const conv = Fx.createStereoConvolver(ir, ir);
  const L = Float64Array.from(x);
  const R = Float64Array.from(x);
  const oL = new Float64Array(256);
  const oR = new Float64Array(256);
  t = process.hrtime.bigint();
  for (let off = 0; off < L.length; off += 256) conv.process(L.subarray(off, off + 256), R.subarray(off, off + 256), oL, oR, 256);
  const convRt = sec / (Number(process.hrtime.bigint() - t) / 1e9);
  assert.ok(convRt > 12, `stereo reverb convolver at ${convRt.toFixed(1)}x realtime (two mono convolvers: about 15x)`);
});
