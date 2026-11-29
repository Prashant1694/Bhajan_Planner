// Raw stems must keep the interface's 24-bit samples bit-for-bit. Reading 24-bit PCM gives k / 2^23
// (Web Audio, driver path, DAW decoder), so writing must map that float back to exactly k for every k,
// including positive samples above half scale (the end-to-end test caught a 1 LSB loss there).
const test = require("node:test");
const assert = require("node:assert/strict");
const WavUtils = require("../public/js/live-stream-wav-utils");

function decode24(bytes) {
  const out = new Int32Array(bytes.length / 3);
  for (let i = 0; i < out.length; i++) {
    let v = bytes[i * 3] | (bytes[i * 3 + 1] << 8) | (bytes[i * 3 + 2] << 16);
    if (v & 0x800000) v |= ~0xffffff;
    out[i] = v;
  }
  return out;
}

test("24-bit PCM: float k/2^23 round-trips to exactly k across the full range", () => {
  const ks = [0, 1, -1, 4194303, 4194304, 4194305, 4204262, -4204262, 8388606, 8388607, -8388607, -8388608];
  for (let k = -8388608; k <= 8388607; k += 9973) ks.push(k);
  const floats = Float32Array.from(ks, (k) => k / 8388608);
  const back = decode24(WavUtils.floatToPcmBytes(floats, 24));
  for (let i = 0; i < ks.length; i++) assert.equal(back[i], ks[i], `k=${ks[i]}`);
});

test("24-bit PCM: full scale and overs clamp to the 24-bit range", () => {
  const back = decode24(WavUtils.floatToPcmBytes(Float32Array.from([1, 1.5, -1, -2]), 24));
  assert.deepEqual(Array.from(back), [8388607, 8388607, -8388608, -8388608]);
});
