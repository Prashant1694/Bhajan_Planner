// Audio editor tools (public/js/live-stream-audio-editor.js): each one must do what it says to the audio
// and leave the input untouched.
const test = require("node:test");
const assert = require("node:assert/strict");
const Dsp = require("../public/js/live-stream-dsp");
const Ed = require("../public/js/live-stream-audio-editor");

const SR = 48000;

function tone(n, hz, amp) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i += 1) a[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR);
  return a;
}
function noise(n, seed, amp) {
  const a = new Float32Array(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i += 1) {
    x = (x * 1664525 + 1013904223) >>> 0;
    a[i] = (x / 4294967296 - 0.5) * 2 * amp;
  }
  return a;
}
function rms(a, from = 0, to = a.length) {
  let s = 0;
  for (let i = from; i < to; i += 1) s += a[i] * a[i];
  return Math.sqrt(s / Math.max(1, to - from));
}
const db = (x) => 20 * Math.log10(Math.max(1e-12, x));
// dominant frequency from upward zero crossings
function pitchOf(a, from = 0, to = a.length) {
  let count = 0;
  for (let i = from + 1; i < to; i += 1) if (a[i - 1] <= 0 && a[i] > 0) count += 1;
  return (count * SR) / (to - from);
}

test("simple tools: gain, invert, reverse, DC removal, fades, and the input is never modified", () => {
  const src = tone(4800, 440, 0.5);
  const keep = new Float32Array(src);
  const ch = [src, null];
  assert.ok(Math.abs(Ed.peakOf(Ed.gain(ch, -6)) - 0.5 * Math.pow(10, -6 / 20)) < 1e-6);
  assert.equal(Ed.invert(ch)[0][100], -src[100]);
  assert.equal(Ed.reverse(ch)[0][0], src[src.length - 1]);
  assert.equal(Ed.reverse(ch)[1], null, "a missing channel stays missing");
  const offset = Float32Array.from(src, (v) => v + 0.2);
  assert.ok(Math.abs(Ed.removeDc([offset])[0].reduce((a, b) => a + b, 0) / src.length) < 1e-6);

  const dc = new Float32Array(1000).fill(1);
  const faded = Ed.fade([dc], { inFrames: 100, outFrames: 200, shape: "equalPower" })[0];
  assert.equal(faded[0], 0);
  assert.ok(Math.abs(faded[50] - Math.sin(Math.PI / 4)) < 1e-6);
  assert.equal(faded[500], 1);
  assert.equal(faded[999], 0);
  assert.ok(faded[900] > 0.5 && faded[900] < 1);
  assert.deepEqual(src, keep);
  assert.ok(Ed.TOOLS.every((t) => typeof Ed[t.id] === "function"), "every listed tool exists");
});

test("normalise to a peak or to a loudness target (without overshooting the ceiling)", () => {
  const ch = [tone(SR * 4, 440, 0.1), tone(SR * 4, 440, 0.1)];
  const peak = Ed.normalizePeak(ch, -3);
  assert.ok(Math.abs(db(Ed.peakOf(peak.channels)) + 3) < 0.01);

  const loud = Ed.normalizeLoudness(ch, { targetLufs: -18, sampleRate: SR });
  const after = Dsp.analyzeLoudnessFull(loud.channels[0], loud.channels[1], SR).integratedLufs;
  assert.ok(Math.abs(after + 18) < 0.1, `got ${after} LUFS`);
  assert.equal(loud.limitedByPeak, false);

  const capped = Ed.normalizeLoudness(ch, { targetLufs: 0, ceilingDb: -1, sampleRate: SR });
  assert.equal(capped.limitedByPeak, true);
  assert.ok(db(Ed.peakOf(capped.channels)) <= -0.99);
});

test("declick repairs clicks and leaves everything else bit-identical", () => {
  const clean = tone(SR, 330, 0.4);
  const dirty = new Float32Array(clean);
  const clicks = [5000, 12345, 30000, 41000];
  clicks.forEach((at, k) => { dirty[at] += k % 2 ? 0.5 : -0.6; dirty[at + 1] -= 0.3; });
  const res = Ed.declick([dirty], { sensitivity: 5 });
  assert.equal(res.repaired, clicks.length);
  const y = res.channels[0];
  let worstAtClicks = 0;
  let changedElsewhere = 0;
  for (let i = 0; i < y.length; i += 1) {
    const near = clicks.some((c) => Math.abs(i - c) <= 8);
    if (near) worstAtClicks = Math.max(worstAtClicks, Math.abs(y[i] - clean[i]));
    else if (y[i] !== dirty[i]) changedElsewhere += 1;
  }
  assert.ok(worstAtClicks < 0.02, `residual at the clicks ${worstAtClicks}`);
  assert.equal(changedElsewhere, 0);
  // clean programme (a tone with its own sharp-ish harmonics) is not "repaired"
  const music = Float32Array.from(clean, (v, i) => v + 0.1 * Math.sin((2 * Math.PI * 5200 * i) / SR));
  assert.equal(Ed.declick([music]).repaired, 0);
});

test("noise reduction turns the hiss down and keeps the music", () => {
  const n = SR * 3;
  const hiss = noise(n, 11, 0.02);
  const x = new Float32Array(hiss);
  // one second of noise only, then a tone
  for (let i = SR; i < n; i += 1) x[i] += 0.3 * Math.sin((2 * Math.PI * 440 * i) / SR);
  const res = Ed.reduceNoise([x], { profileRange: [0, SR], reductionDb: 18 });
  const y = res.channels[0];
  assert.equal(y.length, n);
  const hissBefore = db(rms(x, 4800, SR - 4800));
  const hissAfter = db(rms(y, 4800, SR - 4800));
  assert.ok(hissAfter < hissBefore - 12, `hiss ${hissBefore.toFixed(1)} -> ${hissAfter.toFixed(1)} dB`);
  const toneBefore = db(rms(x, 2 * SR, 2.5 * SR));
  const toneAfter = db(rms(y, 2 * SR, 2.5 * SR));
  assert.ok(Math.abs(toneAfter - toneBefore) < 0.5, `tone ${toneBefore.toFixed(2)} -> ${toneAfter.toFixed(2)} dB`);
  // under the tone the hiss is lower too: what is left after removing the tone itself
  const residual = (a) => { let s = 0; for (let i = 2 * SR; i < 2.5 * SR; i += 1) { const d = a[i] - 0.3 * Math.sin((2 * Math.PI * 440 * i) / SR); s += d * d; } return db(Math.sqrt(s / (SR / 2))); };
  assert.ok(residual(y) < residual(x) - 6, `noise under the tone ${residual(x).toFixed(1)} -> ${residual(y).toFixed(1)} dB`);

  // automatic print (no noise-only selection given) still helps
  const auto = Ed.reduceNoise([x], { reductionDb: 12 }).channels[0];
  assert.ok(db(rms(auto, 4800, SR - 4800)) < hissBefore - 6);
});

test("time-stretch changes the length, not the pitch; pitch shift the other way round", () => {
  const n = SR * 2;
  const x = tone(n, 440, 0.3);
  for (const ratio of [0.8, 1.25, 1.5]) {
    const y = Ed.timeStretch([x], ratio, { sampleRate: SR })[0];
    assert.equal(y.length, Math.round(n * ratio));
    assert.ok(Math.abs(pitchOf(y, 4800, y.length - 4800) - 440) < 2, `pitch at ${ratio}x: ${pitchOf(y, 4800, y.length - 4800)}`);
    assert.ok(Math.abs(db(rms(y, 4800, y.length - 4800)) - db(rms(x))) < 0.5, `level at ${ratio}x`);
  }
  const up = Ed.pitchShift([x, x], 12, { sampleRate: SR });
  assert.equal(up[0].length, n);
  assert.ok(Math.abs(pitchOf(up[0], 4800, n - 4800) - 880) < 4, `octave up: ${pitchOf(up[0], 4800, n - 4800)}`);
  const down = Ed.pitchShift([x], -5, { sampleRate: SR })[0];
  assert.ok(Math.abs(pitchOf(down, 4800, n - 4800) - 440 * Math.pow(2, -5 / 12)) < 3);
  assert.deepEqual(Ed.timeStretch([x], 1)[0], x);
});

test("cut points snap to zero crossings; silences between items are found and trimmed", () => {
  const x = tone(SR, 100, 0.5);                     // crosses zero every 240 samples
  assert.equal(Ed.findZeroCrossing(x, 250), 240);
  assert.equal(Ed.findZeroCrossing(x, 250, { direction: "forward" }), 480);
  assert.deepEqual(Ed.snapRangeToZeroCrossings([x], 1000, 5000), [960, 5040]);
  assert.ok(Math.abs(x[Ed.findZeroCrossing(x, 12345)]) < 0.04);

  // two "bhajans" with a 3 s gap, 1 s of silence at each end
  const n = SR * 9;
  const y = noise(n, 3, 0.0005);                    // room tone at about -70 dBFS
  for (let i = SR; i < 3 * SR; i += 1) y[i] += 0.2 * Math.sin((2 * Math.PI * 300 * i) / SR);
  for (let i = 6 * SR; i < 8 * SR; i += 1) y[i] += 0.2 * Math.sin((2 * Math.PI * 300 * i) / SR);
  const gaps = Ed.detectSilences([y], { sampleRate: SR, minSilenceSec: 2 });
  assert.equal(gaps.length, 1);
  assert.ok(Math.abs(gaps[0].startFrame - 3 * SR) <= 2400 && Math.abs(gaps[0].endFrame - 6 * SR) <= 2400);
  const trimmed = Ed.trimSilence([y], { sampleRate: SR, padSec: 0.25 });
  assert.ok(Math.abs(trimmed.startFrame - 0.75 * SR) <= 2400, `start ${trimmed.startFrame}`);
  assert.ok(Math.abs(trimmed.endFrame - 8.25 * SR) <= 2400, `end ${trimmed.endFrame}`);
  assert.equal(trimmed.channels[0].length, trimmed.endFrame - trimmed.startFrame);
});

test("a tool can be applied to a selection only, blended in at its edges", () => {
  const x = tone(SR, 200, 0.5);
  const y = Ed.applyToRange([x], 10000, 20000, (sel) => Ed.gain(sel, -120))[0];
  assert.equal(y[5000], x[5000]);
  assert.equal(y[30000], x[30000]);
  assert.ok(Math.abs(y[15000]) < 1e-6);
  assert.ok(Math.abs(y[10001]) > 0 && Math.abs(y[10001] - x[10001]) < Math.abs(x[10001]) * 0.1, "edge is blended, not cut");
  assert.throws(() => Ed.applyToRange([x], 0, 1000, (sel) => Ed.timeStretch(sel, 2)), /length/);
});
