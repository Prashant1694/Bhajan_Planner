// Phase 9: stems on the 16-bit grid are held as 16-bit integers (DawMedia.CompactPcm), half the memory of
// float32. The decoder must give back exactly the samples the float path gave, switch to float32 the moment
// a stem leaves the grid, and every reader (the mix engine, waveforms, markers, alignment) must give
// bit-identical results with compact stems.
/* global File */
const test = require("node:test");
const assert = require("node:assert/strict");
const DawMedia = require("../public/js/live-stream-daw-media");
const WavUtils = require("../public/js/live-stream-wav-utils");
require("../public/js/live-stream-dsp");
require("../public/js/live-stream-schema");
require("../public/js/live-stream-fx-core");
const Engine = require("../public/js/live-stream-daw-engine");
require("../public/js/live-stream-mixer");
const Mix = require("../public/js/live-stream-mix-engine");
const Markers = require("../public/js/live-stream-markers");
const FS = require("../public/js/live-stream-finish-session");

const SR = 48000;

function grid16(n, seed) {
  const out = new Int16Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = Math.round(12000 * Math.sin(i * 0.013) * (0.5 + 0.5 * Math.sin(i / 7000)) + ((x >>> 20) - 2048));
  }
  return out;
}

// A mono 24-bit WAV of the given integer samples (k << 8 puts a 16-bit value on the 24-bit grid).
function wav24(values24) {
  const n = values24.length;
  const bytes = new Uint8Array(44 + n * 3);
  const dv = new DataView(bytes.buffer);
  bytes.set([82, 73, 70, 70], 0);
  dv.setUint32(4, 36 + n * 3, true);
  bytes.set([87, 65, 86, 69, 102, 109, 116, 32], 8);
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, SR, true);
  dv.setUint32(28, SR * 3, true);
  dv.setUint16(32, 3, true);
  dv.setUint16(34, 24, true);
  bytes.set([100, 97, 116, 97], 36);
  dv.setUint32(40, n * 3, true);
  for (let i = 0; i < n; i++) {
    const v = values24[i] & 0xffffff;
    bytes[44 + 3 * i] = v & 0xff;
    bytes[45 + 3 * i] = (v >> 8) & 0xff;
    bytes[46 + 3 * i] = (v >> 16) & 0xff;
  }
  return new File([bytes], "Ch1_Vocals_DRY.wav");
}

const fakeCtx = {
  sampleRate: SR,
  createBuffer(ch, len, sr) {
    const arrs = Array.from({ length: ch }, () => new Float32Array(len));
    return { numberOfChannels: ch, length: len, sampleRate: sr, duration: len / sr, getChannelData: (c) => arrs[c], copyToChannel: (src, c, off) => arrs[c].set(src, off) };
  }
};

test("decoding: 16-bit-grid stems become Int16 with exactly the float path's samples; off-grid stems stay float32", async () => {
  const ints = grid16(70000, 3);
  const file = wav24(Array.from(ints, (k) => k * 256));
  const ref = await DawMedia.decodeWavProgressive(file, fakeCtx);
  const c = await DawMedia.decodeWavCompact(file, { sampleRate: SR, sliceBytes: 3 * 1000 });
  assert.equal(c.kind, "int16");
  assert.equal(c.bytes, 2 * ints.length, "half the memory of float32");
  assert.deepEqual(Array.from(c.data), Array.from(ints));
  assert.deepEqual(Array.from(c.toFloat32(0, c.length)), Array.from(ref.getChannelData(0)));
  assert.deepEqual(Array.from(c.toFloat32(500, 900)), Array.from(ref.getChannelData(0).subarray(500, 900)));
  assert.equal(c.duration, ints.length / SR);

  // one sample off the grid in the middle of a slice, and one at a slice boundary
  for (const at of [41234, 3000]) {
    const vals = Array.from(ints, (k) => k * 256);
    vals[at] += 7;
    const f = wav24(vals);
    const want = (await DawMedia.decodeWavProgressive(f, fakeCtx)).getChannelData(0);
    const got = await DawMedia.decodeWavCompact(f, { sampleRate: SR, sliceBytes: 3 * 1000 });
    assert.equal(got.kind, "float32", `off the grid at ${at}`);
    assert.deepEqual(Array.from(got.data), Array.from(want));
    assert.equal(got.getChannelData(0), got.data, "a float32 stem is its own channel data");
  }
  // not for this decoder: another rate, or a stereo file
  assert.equal(await DawMedia.decodeWavCompact(file, { sampleRate: 44100 }), null);
  const stereo = new File([WavUtils.encodeStereoWavBuffer({ left: new Float32Array(100), right: new Float32Array(100), sampleRate: SR, bitDepth: 24 })], "s.wav");
  assert.equal(await DawMedia.decodeWavCompact(stereo, { sampleRate: SR }), null);

  // the rare paths: a whole float channel once, a Web Audio buffer built in pieces
  const whole = c.getChannelData(0);
  assert.equal(whole, c.getChannelData(0), "made once");
  assert.equal(c.bytes, 2 * ints.length + 4 * ints.length);
  const ab = c.asAudioBuffer((ch, len, sr) => fakeCtx.createBuffer(ch, len, sr));
  assert.deepEqual(Array.from(ab.getChannelData(0)), Array.from(whole));
});

test("the mix engine, waveforms, markers and alignment give bit-identical results with compact stems", async () => {
  const n = SR * 6;
  const i1 = grid16(n, 11);
  const i2 = grid16(n, 12);
  const f1 = Float32Array.from(i1, (k) => k / 32768);
  const f2 = Float32Array.from(i2, (k) => k / 32768);
  const c1 = new DawMedia.CompactPcm(i1, 1 / 32768, SR);
  const c2 = new DawMedia.CompactPcm(i2, 1 / 32768, SR);

  const project = () => {
    const st = Engine.createInitialState();
    const src = Engine.addSource(st, { id: "s", name: "S", duration: n / SR, sampleRate: SR, hasTwoTracks: true });
    Engine.appendClip(st, { sourceId: src, duration: n / SR });
    Engine.splitAt(st, 2.5);
    st.clips[0].gainDb = -2.5;
    st.clips[1].fadeInSec = 0.3;
    st.clips[1].fadeOutSec = 0.7;
    st.tracks[0].pan = -30;
    st.tracks[1].gain = 80;
    return { st, src };
  };
  const render = async (a, b) => {
    const { st, src } = project();
    return Mix.renderTimeline({ state: st, sources: { [src]: { hasTwoTracks: true, ch1: a, ch2: b, stereo: null } }, sampleRate: SR, frames: n + SR, yield: false });
  };
  const ref = await render([f1], [f2]);
  const got = await render(c1, c2);
  let diff = 0;
  for (let i = 0; i < ref.left.length; i++) diff = Math.max(diff, Math.abs(ref.left[i] - got.left[i]), Math.abs(ref.right[i] - got.right[i]));
  assert.equal(diff, 0, "bit-identical mix");

  assert.deepEqual(DawMedia.buildWaveformPyramid(c1.data, c1.scale), DawMedia.buildWaveformPyramid(f1));
  assert.deepEqual(Array.from(Markers.levelEnvelope(c2.data, SR, 0.5, c2.scale)), Array.from(Markers.levelEnvelope(f2, SR, 0.5)));
  assert.deepEqual(
    Markers.suggestMarkers({ instruments: c2.data, instrumentsScale: c2.scale, sampleRate: SR, durationSec: n / SR, minBhajanSec: 1 }),
    Markers.suggestMarkers({ instruments: f2, sampleRate: SR, durationSec: n / SR, minBhajanSec: 1 })
  );
  assert.deepEqual(
    Array.from(FS.alignmentEnvelope([c1.data, c2.data], SR, 0.01, [c1.scale, c2.scale])),
    Array.from(FS.alignmentEnvelope([f1, f2], SR, 0.01))
  );
});
