// Phase 2: one DSP implementation for the live console and the DAW render.
// Golden hashes were captured from the original stand-alone worklet (commit 5fcb227) before the strip
// dynamics moved into live-stream-dsp.js, so these prove the move changed nothing audible (bit-exact).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const H = require("./helpers/workletHarness");

const DSP = path.join(__dirname, "../public/js/live-stream-dsp.js");
const WORKLET = path.join(__dirname, "../public/js/live-stream-worklet.js");
const Dsp = require(DSP);

const GOLDEN = {
  A48: "23dfab1ae4161d27ed4e9af1c43f6ded714d9bb280cbe58a3791635ac4400018",
  AB48: "c55060d7a6efeb7e20466afd8e6306b637f9be704c7915d83208edae096d6e3d",
  A44: "af06854bf6eeaa34aad4b899013af4541e7790f739a0d35a27cef2b652be7e3b",
  pcmTelemetry: "633eee140ea27b06b370d67d8b52aa25a851add72fae985726c17a7604913f64"
};

function liveStrip(sr, paramsA, paramsB) {
  const { registered } = H.loadWorkletScope([DSP, WORKLET], sr);
  const proc = new registered["bp-pro-dsp"]();
  const sig = H.makeTestSignal(sr, 2);
  H.sendParams(proc, paramsA);
  if (!paramsB) return { sig, ...H.runProcessorBlocks(proc, sig.L, sig.R), proc };
  const half = Math.floor(sig.n / 2 / 128) * 128;
  const a = H.runProcessorBlocks(proc, sig.L.subarray(0, half), sig.R.subarray(0, half));
  H.sendParams(proc, paramsB);
  const b = H.runProcessorBlocks(proc, sig.L.subarray(half), sig.R.subarray(half));
  const outL = new Float32Array(sig.n);
  const outR = new Float32Array(sig.n);
  outL.set(a.outL, 0); outL.set(b.outL, half);
  outR.set(a.outR, 0); outR.set(b.outR, half);
  return { sig, outL, outR, proc };
}

test("live strip dynamics (bp-pro-dsp) is bit-identical to the original worklet", () => {
  const a48 = liveStrip(48000, H.STRIP_PARAMS_A);
  assert.equal(H.hashFloat32(a48.outL, a48.outR), GOLDEN.A48);
  assert.equal(a48.proc.port.sent.filter((m) => m.type === "dsp-meters").length, 30);

  const ab48 = liveStrip(48000, H.STRIP_PARAMS_A, H.STRIP_PARAMS_B);
  assert.equal(H.hashFloat32(ab48.outL, ab48.outR), GOLDEN.AB48, "parameter changes mid-stream");

  const a44 = liveStrip(44100, H.STRIP_PARAMS_A);
  assert.equal(H.hashFloat32(a44.outL, a44.outR), GOLDEN.A44, "44.1 kHz devices");
});

test("DAW offline render of a strip equals the live console output exactly", () => {
  const live = liveStrip(48000, H.STRIP_PARAMS_A);
  const offline = Dsp.processStripDynamicsOffline(live.sig.L, live.sig.R, H.STRIP_PARAMS_A, 48000);
  assert.equal(H.hashFloat32(offline.left, offline.right), H.hashFloat32(live.outL, live.outR));
  assert.equal(offline.latencySamples, 72, "1.5 ms lookahead at 48 kHz, reported for delay compensation");
});

test("strip output is clean: finite samples and the limiter holds its ceiling", () => {
  const { outL, outR } = liveStrip(48000, H.STRIP_PARAMS_A);
  const ceiling = Math.pow(10, -1 / 20) * 0.975;
  let peak = 0;
  for (let i = 0; i < outL.length; i++) {
    assert.ok(Number.isFinite(outL[i]) && Number.isFinite(outR[i]));
    peak = Math.max(peak, Math.abs(outL[i]), Math.abs(outR[i]));
  }
  assert.ok(peak <= ceiling + 1e-6, `peak ${peak} exceeds ceiling ${ceiling}`);
  assert.ok(peak > 0.3, "signal is not muted");
});

test("master telemetry (K-weighted loudness + true peak) is unchanged in the worklet", () => {
  const crypto = require("node:crypto");
  const { registered } = H.loadWorkletScope([DSP, WORKLET], 48000);
  const cap = new registered["bp-pcm-capture"]();
  const sig = H.makeTestSignal(48000, 1);
  H.runProcessorBlocks(cap, sig.L, sig.R);
  const tele = cap.port.sent.filter((m) => m.type === "master-telemetry").map((m) => [m.kwMeanSq, m.truePeak, m.peakL]);
  assert.equal(tele.length, 10);
  assert.equal(crypto.createHash("sha256").update(JSON.stringify(tele)).digest("hex"), GOLDEN.pcmTelemetry);
});

test("worklet refuses to load without the shared DSP (fails loudly, never silently differs)", () => {
  assert.throws(() => H.loadWorkletScope([WORKLET], 48000), /live-stream-dsp\.js must be added/);
});
