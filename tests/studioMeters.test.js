// Live console meter maths (public/js/live-stream-meters.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../public/js/live-stream-meters");

test("peak / RMS of a -6 dBFS sine, silence floor and clip flag", () => {
  const n = 4800;
  const amp = Math.pow(10, -6 / 20);
  const sine = Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * 1000 * i) / 48000));
  const m = M.measureBlock(sine);
  assert.ok(Math.abs(m.peakDb + 6) < 0.05);
  assert.ok(Math.abs(m.rmsDb + 9.01) < 0.05, "sine RMS is 3.01 dB below peak");
  assert.equal(m.clipping, false);
  const silent = M.measureBlock(new Float32Array(128));
  assert.equal(silent.peakDb, M.FLOOR_DB);
  assert.equal(M.formatMeterDb(silent.peakDb), "-∞ dB");
  assert.equal(M.measureBlock(Float32Array.from([0.97, -0.1])).clipping, true);
  assert.equal(M.meterPercent(0), 100);
  assert.equal(M.meterPercent(-54), 0);
  assert.equal(M.meterPercent(-27), 50);
});

test("gain reduction scaling", () => {
  assert.equal(M.clampGainReduction(3), 0, "positive values are not gain reduction");
  assert.equal(M.gainReductionPercent(-9), 50);
  assert.equal(M.gainReductionPercent(-40), 100);
  assert.equal(M.gainReductionPercent("bad"), 0);
});

test("short-term loudness over the 3 s window", () => {
  const meter = M.createMasterMeter();
  const lufsToMeanSq = (lufs) => Math.pow(10, (lufs + 0.691) / 10);
  for (let i = 0; i < 31; i++) meter.ingest({ kwMeanSq: lufsToMeanSq(-23), peakL: 0.5, truePeak: 0.6 });
  assert.ok(Math.abs(meter.state.shortTermLufs + 23) < 1e-9);
  assert.equal(meter.state.kwRing.length, 31);
  // A louder second fills the window gradually; old blocks drop out after 31.
  for (let i = 0; i < 31; i++) meter.ingest({ kwMeanSq: lufsToMeanSq(-14) });
  assert.ok(Math.abs(meter.state.shortTermLufs + 14) < 1e-9);
  assert.equal(meter.state.kwRing.length, 31);
  meter.reset();
  assert.equal(meter.state.shortTermLufs, -Infinity);
  meter.ingest({ kwMeanSq: 0 });
  assert.equal(meter.state.shortTermLufs, -Infinity, "digital silence has no loudness");
});
