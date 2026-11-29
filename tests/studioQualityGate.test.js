// Phase 8: the quality gate before upload (public/js/live-stream-quality-gate.js) judges what listeners
// will hear: for a lossy file the decoded numbers, not the master's.
const test = require("node:test");
const assert = require("node:assert/strict");
const G = require("../public/js/live-stream-quality-gate");

const good = {
  format: { id: "flac_24", label: "FLAC 24-bit", lossy: false },
  targetLufs: -14,
  ceilingDb: -1,
  master: { integratedLufs: -14.2, truePeakDb: -1.05, samplePeakDb: -1.4, durationSec: 600.5 },
  lossless: { verified: true },
  expectedDurationSec: 600.5,
  dropouts: [],
  stems: { ok: true, bitExact: true },
  markerCheck: { ok: true, issues: [] }
};
const status = (res) => Object.fromEntries(res.checks.map((c) => [c.id, c.status]));

test("a clean lossless master passes every check", () => {
  const res = G.evaluate(good);
  assert.equal(res.pass, true);
  assert.deepEqual(status(res), { loudness: "pass", truePeak: "pass", clipping: "pass", file: "pass", duration: "pass", dropouts: "pass", stems: "pass", markers: "pass" });
  assert.equal(res.summary, "All checks passed.");
  assert.match(res.checks.find((c) => c.id === "stems").detail, /bit-exact/);
});

test("a lossy file is judged on its decoded peaks, with the ceiling to use instead", () => {
  const mp3 = Object.assign({}, good, {
    format: { id: "mp3_128", label: "MP3 128 kbps", lossy: true },
    lossless: null,
    decoded: { integratedLufs: -14.1, truePeakDb: 0.4, samplePeakDb: 0, clippedSamples: 37, durationSec: 600.55 }
  });
  const res = G.evaluate(mp3);
  assert.equal(res.pass, false);
  const tp = res.checks.find((c) => c.id === "truePeak");
  assert.equal(tp.status, "fail");
  assert.match(tp.detail, /after decoding: it will clip/);
  assert.match(tp.fix, /-3\.0 dBTP/);
  assert.equal(G.suggestedCeiling(-1, 0.4), -3);
  assert.equal(G.suggestedCeiling(-1, -0.8), -1.5);
  assert.equal(res.checks.find((c) => c.id === "clipping").detail, "37 samples at full scale after decoding.");
  assert.equal(res.checks.find((c) => c.id === "duration").status, "pass", "lossy files get a little slack");
  // Over the ceiling but below full scale: a note, not a failure.
  const mild = G.evaluate(Object.assign({}, mp3, { decoded: Object.assign({}, mp3.decoded, { truePeakDb: -0.6, samplePeakDb: -0.9, clippedSamples: 0 }) }));
  assert.equal(mild.pass, true);
  assert.equal(mild.checks.find((c) => c.id === "truePeak").status, "warn");
  // No decoder in this browser: the gate says so.
  assert.equal(G.evaluate(Object.assign({}, mp3, { decoded: null })).checks.find((c) => c.id === "file").status, "warn");
});

test("loudness, length, silence, stems and markers", () => {
  const off = G.evaluate(Object.assign({}, good, { master: Object.assign({}, good.master, { integratedLufs: -17.5 }) }));
  assert.equal(off.checks.find((c) => c.id === "loudness").status, "fail");
  const capped = G.evaluate(Object.assign({}, good, { gainCapped: true, master: Object.assign({}, good.master, { integratedLufs: -17.5 }) }));
  assert.equal(capped.checks.find((c) => c.id === "loudness").status, "warn");
  assert.match(capped.checks.find((c) => c.id === "loudness").fix, /Protect Dynamics/);
  const silent = G.evaluate(Object.assign({}, good, { master: { integratedLufs: -Infinity, truePeakDb: -Infinity, samplePeakDb: -Infinity, durationSec: 600.5 } }));
  assert.equal(silent.checks.find((c) => c.id === "loudness").status, "fail");
  const noTarget = G.evaluate(Object.assign({}, good, { targetLufs: null, master: Object.assign({}, good.master, { integratedLufs: -19 }) }));
  assert.equal(noTarget.checks.find((c) => c.id === "loudness").status, "pass");

  const short = G.evaluate(Object.assign({}, good, { master: Object.assign({}, good.master, { durationSec: 590 }) }));
  assert.equal(short.checks.find((c) => c.id === "duration").status, "fail");
  const drops = G.evaluate(Object.assign({}, good, { dropouts: [{ atSec: 3725, durationSec: 0.12 }] }));
  assert.equal(drops.pass, true);
  assert.match(drops.checks.find((c) => c.id === "dropouts").detail, /1:02:05 \(120 ms\)/);
  assert.equal(G.evaluate(Object.assign({}, good, { stems: null })).checks.find((c) => c.id === "stems").status, "warn");
  assert.equal(G.evaluate(Object.assign({}, good, { stems: { ok: false, problems: ["CH2 changed since recording."] } })).checks.find((c) => c.id === "stems").detail, "CH2 changed since recording.");

  const marks = G.evaluate(Object.assign({}, good, { markerCheck: { ok: false, issues: [{ type: "outside", message: "\"X\" (2:00:00) starts outside the audio." }, { type: "missing", message: "\"Y\" from the plan has no marker." }] } }));
  assert.equal(marks.checks.find((c) => c.id === "markers").status, "fail");
  const notes = G.evaluate(Object.assign({}, good, { markerCheck: { ok: true, issues: [{ type: "missing", message: "\"Y\" from the plan has no marker." }] } }));
  assert.equal(notes.checks.find((c) => c.id === "markers").status, "warn");
  assert.equal(notes.summary, "Passed with 1 note.");
  const bad = G.evaluate(Object.assign({}, good, { lossless: { verified: false, detail: "Frame 12 differs." } }));
  assert.equal(bad.summary, "1 check failed: file check.");
});

test("dropout detector finds digital silence inside the programme only", () => {
  const sr = 1000;
  const d = G.createDropoutDetector(sr, { minMs: 20 });
  const block = (n, v) => new Float32Array(n).fill(v);
  d.push(block(500, 0), block(500, 0)); // lead-in silence: not a dropout
  d.push(block(300, 0.1), block(300, 0.1));
  d.push(block(10, 0), block(10, 0)); // 10 ms: too short
  d.push(block(100, 0.1), block(100, 0.1));
  d.push(block(15, 0), block(15, 0));
  d.push(block(15, 0), block(15, 0)); // 30 ms across two blocks
  const r = block(100, 0.1);
  r[50] = 0.2;
  d.push(block(100, 0.1), r);
  d.push(block(60, 0), block(60, 0.05)); // left silent, right not: not a dropout
  d.push(block(400, 0), block(400, 0)); // tail silence: not a dropout
  assert.deepEqual(d.result(), [{ atSec: 0.91, durationSec: 0.03 }]);

  const c = G.createClipCounter();
  c.push(new Float32Array([0.5, 1, -1, 0.2]), new Float32Array([0.1, 0.1, 0.1, 0.99999]));
  assert.equal(c.result().clippedSamples, 3);
  assert.equal(c.result().samplePeakDb, 0);
});
