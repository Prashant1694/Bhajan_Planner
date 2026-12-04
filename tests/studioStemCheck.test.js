// The stems' check after Stop: WAV headers and stem verification (public/js/live-stream-stem-check.js).
// The stems are edited in the user's own DAW; the studio only checks them and publishes the final MP3.
/* global File */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const F = require("../public/js/live-stream-stem-check");

function wav({ frames, sampleRate = 48000, bitDepth = 24, channels = 1, dataSize = null, extensible = false, seed = 1 }) {
  const block = channels * (bitDepth / 8);
  const pcm = new Uint8Array(frames * block);
  let x = seed;
  for (let i = 0; i < pcm.length; i++) pcm[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
  const fmtLen = extensible ? 40 : 16;
  const head = new Uint8Array(12 + 8 + fmtLen + 8);
  const dv = new DataView(head.buffer);
  head.set([82, 73, 70, 70], 0);
  dv.setUint32(4, head.length - 8 + pcm.length, true);
  head.set([87, 65, 86, 69, 102, 109, 116, 32], 8);
  dv.setUint32(16, fmtLen, true);
  dv.setUint16(20, extensible ? 0xfffe : 1, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * block, true);
  dv.setUint16(32, block, true);
  dv.setUint16(34, bitDepth, true);
  if (extensible) {
    dv.setUint16(36, 22, true);
    dv.setUint16(44, 1, true); // sub-format GUID starts with the PCM tag
  }
  const d = 20 + fmtLen;
  head.set([100, 97, 116, 97], d);
  dv.setUint32(d + 4, dataSize == null ? pcm.length : dataSize, true);
  const bytes = new Uint8Array(head.length + pcm.length);
  bytes.set(head);
  bytes.set(pcm, head.length);
  return { bytes, pcm, sha: crypto.createHash("sha256").update(pcm).digest("hex") };
}

const hashPcm = async (file, header) => crypto.createHash("sha256")
  .update(new Uint8Array(await file.slice(header.dataOffset, header.dataOffset + header.dataBytes).arrayBuffer()))
  .digest("hex");

test("WAV header: plain, extensible, and a crash-sized data chunk", () => {
  const a = wav({ frames: 1000 });
  const h = F.parseWavHeader(a.bytes, a.bytes.length);
  assert.deepEqual([h.formatTag, h.channels, h.sampleRate, h.bitDepth, h.dataOffset, h.dataBytes], [1, 1, 48000, 24, 44, 3000]);
  const ext = wav({ frames: 10, extensible: true, bitDepth: 16, sampleRate: 44100 });
  assert.deepEqual([F.parseWavHeader(ext.bytes).formatTag, F.parseWavHeader(ext.bytes).dataOffset], [1, 68]);
  const crashed = wav({ frames: 100, dataSize: 0 });
  assert.equal(F.parseWavHeader(crashed.bytes.slice(0, 200), crashed.bytes.length).dataBytes, 300);
  assert.equal(F.parseWavHeader(new Uint8Array(20)), null);
});

test("stems: aligned and matching the bridge's fingerprints; every kind of problem is named", async () => {
  const c1 = wav({ frames: 4800, seed: 1 });
  const c2 = wav({ frames: 4800, seed: 2 });
  const stems = [
    { role: "ch1", file: new File([c1.bytes], "Ch1_Vocals_DRY.wav") },
    { role: "ch2", file: new File([c2.bytes], "Ch2_Instruments_DRY.wav") }
  ];
  const ok = await F.verifyStems(stems, { hashPcm, recorded: { ch1: c1.sha, ch2: c2.sha }, bitExact: true, source: "bridge" });
  assert.equal(ok.ok, true, ok.problems.join(" "));
  assert.deepEqual([ok.aligned, ok.frameDiff, ok.bitExact], [true, 0, true]);
  assert.deepEqual(ok.stems.map((s) => [s.role, s.frames, s.pcmSha256 === s.recordedPcmSha256]), [["ch1", 4800, true], ["ch2", 4800, true]]);

  const damaged = new Uint8Array(c2.bytes);
  damaged[500] ^= 0x10;
  const bad = await F.verifyStems([stems[0], { role: "ch2", file: new File([damaged], "Ch2_Instruments_DRY.wav") }], { hashPcm, recorded: { ch1: c1.sha, ch2: c2.sha } });
  assert.deepEqual(bad.problems, ["CH2 (instruments) on disk differs from what was recorded."]);

  const later = await F.verifyStems([stems[0], { role: "ch2", file: new File([damaged], "x.wav") }], { hashPcm, expected: ok.stems, expectedAt: "2026-11-28T10:00:00Z" });
  assert.deepEqual(later.problems, ["CH2 (instruments) changed since it was checked on 2026-11-28."]);

  const short = wav({ frames: 4320, seed: 2 });
  const misaligned = await F.verifyStems([stems[0], { role: "ch2", file: new File([short.bytes], "b.wav") }], { hashPcm });
  assert.equal(misaligned.aligned, false);
  assert.deepEqual(misaligned.problems, ["CH2 (instruments) is 480 frames (0.010 s) shorter than the other stem."]);

  const stereo = wav({ frames: 10, channels: 2 });
  const odd = await F.verifyStems([{ role: "ch1", file: new File([stereo.bytes], "s.wav") }, { role: "ch2", file: new File([new Uint8Array(30)], "junk.wav") }], {});
  assert.deepEqual(odd.problems, ["CH1 (vocals): 2 channels (a stem is mono).", "CH2 (instruments): not a readable WAV file."]);
  assert.deepEqual((await F.verifyStems([], {})).problems, ["No stems were found."]);
});
