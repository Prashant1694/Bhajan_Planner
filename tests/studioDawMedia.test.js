// DAW media helpers (public/js/live-stream-daw-media.js).
/* global TextEncoder */
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../public/js/live-stream-daw-media");
const WavUtils = require("../public/js/live-stream-wav-utils");

const mockCtx = {
  createBuffer(numberOfChannels, length, sampleRate) {
    const data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    return { numberOfChannels, length, sampleRate, getChannelData: (c) => data[c] };
  }
};

test("WAV fallback decoder reads 24-bit stereo exactly (within one LSB)", () => {
  const n = 2400;
  const left = Float32Array.from({ length: n }, (_, i) => 0.6 * Math.sin(i / 7));
  const right = Float32Array.from({ length: n }, (_, i) => -0.4 * Math.cos(i / 11));
  const encoded = WavUtils.encodeStereoWavBuffer({ left, right, sampleRate: 48000, bitDepth: 24, dither: false });
  // The DAW decodes file.arrayBuffer() results, i.e. plain ArrayBuffers.
  const wav = encoded instanceof ArrayBuffer
    ? encoded
    : encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
  const buf = M.decodeWavFallback(wav, mockCtx);
  assert.equal(buf.numberOfChannels, 2);
  assert.equal(buf.length, n);
  assert.equal(buf.sampleRate, 48000);
  const lsb = 1 / 8388608;
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(buf.getChannelData(0)[i] - left[i]) <= 1.5 * lsb);
    assert.ok(Math.abs(buf.getChannelData(1)[i] - right[i]) <= 1.5 * lsb);
  }
  assert.equal(M.decodeWavFallback(new ArrayBuffer(20), mockCtx), null);
  assert.equal(M.decodeWavFallback(new TextEncoder().encode("X".repeat(64)).buffer, mockCtx), null);
});

test("peaks and the waveform pyramid", () => {
  const sig = Float32Array.from({ length: 48000 }, (_, i) => (i < 24000 ? 0.5 : -0.25) * Math.sin(i / 3));
  const p = M.extractPeaks(sig, 100);
  assert.equal(p.min.length, 100);
  assert.equal(p.max.length, 100);
  assert.ok(Math.abs(p.max[10] - 0.5) < 0.01 && Math.abs(p.min[10] + 0.5) < 0.01, "first half at 0.5");
  assert.ok(Math.abs(p.max[90] - 0.25) < 0.01, "second half at 0.25");

  const pyr = M.buildWaveformPyramid(sig);
  assert.deepEqual([pyr.coarse.min.length, pyr.medium.min.length, pyr.fine.min.length], [1200, 4800, 24000]);
  assert.equal(M.pickPyramidTier(pyr, null, 600, 1), pyr.coarse);
  assert.equal(M.pickPyramidTier(pyr, null, 1200, 1), pyr.medium);
  assert.equal(M.pickPyramidTier(pyr, null, 600, 4), pyr.fine, "deep zoom uses the fine tier");
  assert.equal(M.pickPyramidTier(null, "fallback", 600, 1), "fallback");
});

test("PCM chunk concatenation", () => {
  const out = M.concatFloat32Chunks([Float32Array.of(1, 2), Float32Array.of(3), Float32Array.of(4, 5)], 5);
  assert.deepEqual(Array.from(out), [1, 2, 3, 4, 5]);
});
