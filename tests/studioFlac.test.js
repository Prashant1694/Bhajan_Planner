// FLAC export written in plain JavaScript (public/js/live-stream-flac.js), because Chrome's WebCodecs cannot
// encode FLAC on the studio laptop. The archived master must come back bit for bit: every length, every
// signal, both bit depths; the STREAMINFO / SEEKTABLE written over the provisional header must describe the
// file exactly; the decoder (used for verify and for checking files read back from disk) must also read what
// our encoder never writes; the worker must speak its message protocol.
const test = require("node:test");
const assert = require("node:assert/strict");
const { speedFloor } = require("./helpers/bench");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const Flac = require("../public/js/live-stream-flac");

// ------------------------------------------------------------------------------------------------ helpers

function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
}

function channelsOf(count, n) {
  return Array.from({ length: count }, () => new Int32Array(n));
}

function clampTo(bps) {
  const max = 2 ** (bps - 1) - 1;
  return (v) => Math.max(-max - 1, Math.min(max, v));
}

// A drone of a few partials (a tanpura-like sound) with a slow swell, plus a little noise (-60 dBFS).
function musicLike(n, channels, bps, seed, rate = 48000, noise = 0.001) {
  const rand = rng(seed);
  const full = 2 ** (bps - 1) - 1;
  const clamp = clampTo(bps);
  const out = channelsOf(channels, n);
  const partials = [196, 293.66, 392, 587.33];
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const swell = 0.6 + 0.3 * Math.sin(2 * Math.PI * 0.25 * t);
    for (let c = 0; c < channels; c++) {
      let v = 0;
      for (let k = 0; k < partials.length; k++) v += (0.3 / (k + 1)) * Math.sin(2 * Math.PI * partials[k] * t + 0.3 * c * k);
      out[c][i] = clamp(Math.round(full * (swell * v + noise * (rand() + rand() - 1))));
    }
  }
  return out;
}

function fromFn(n, channels, fn) {
  const out = channelsOf(channels, n);
  for (let i = 0; i < n; i++) for (let c = 0; c < channels; c++) out[c][i] = fn(i, c, out);
  return out;
}

// Encodes with pushes of random sizes (zero-length ones included) and patches the header the way the export
// does: header first, then every push / finish output, then STREAMINFO / SEEKTABLE written over the start.
function encodeFile(chans, options, seed = 1, maxPiece = 9000) {
  const enc = Flac.createEncoder(options);
  const header = enc.headerBytes();
  const parts = [header];
  const rand = rng(seed);
  const n = chans[0].length;
  let pushes = 0;
  for (let off = 0; off < n || pushes === 0; pushes++) {
    const take = Math.min(n - off, Math.floor(rand() * maxPiece));
    parts.push(enc.push(chans.map((a) => a.subarray(off, off + take))));
    off += take;
  }
  const fin = enc.finish();
  parts.push(fin.bytes);
  const file = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    file.set(p, o);
    o += p.length;
  }
  file.set(fin.streamInfoBlock, enc.streamInfoOffset);
  if (fin.seekTableBlock) file.set(fin.seekTableBlock, enc.seekTableOffset);
  return { file, fin, enc, header };
}

function pcmBytes(chans, bps) {
  const bytes = Math.ceil(bps / 8);
  const n = chans[0].length;
  const buf = Buffer.alloc(n * chans.length * bytes);
  let p = 0;
  for (let i = 0; i < n; i++) {
    for (const ch of chans) {
      buf.writeIntLE(ch[i], p, bytes);
      p += bytes;
    }
  }
  return buf;
}

const md5Of = (chans, bps) => crypto.createHash("md5").update(pcmBytes(chans, bps)).digest("hex");

function assertSame(got, want, label) {
  assert.equal(got.length, want.length, `${label}: channel count`);
  for (let c = 0; c < want.length; c++) {
    assert.equal(got[c].length, want[c].length, `${label}: length of channel ${c}`);
    for (let i = 0; i < want[c].length; i++) {
      if (got[c][i] !== want[c][i]) assert.fail(`${label}: channel ${c} sample ${i}: ${got[c][i]} != ${want[c][i]}`);
    }
  }
}

function roundTrip(chans, options, label, seed) {
  const r = encodeFile(chans, options, seed);
  const d = Flac.decode(r.file);
  assertSame(d.samples, chans, label);
  assert.equal(d.totalSamples, chans[0].length, `${label}: STREAMINFO total`);
  assert.equal(d.md5Hex, md5Of(chans, options.bitsPerSample), `${label}: STREAMINFO MD5`);
  assert.equal(d.computedMd5Hex, d.md5Hex, `${label}: decoded MD5`);
  return { ...r, d };
}

function streamDecode(file, sliceSize) {
  const sd = Flac.createStreamDecoder();
  const frames = [];
  for (let p = 0; p < file.length; ) {
    const k = typeof sliceSize === "function" ? sliceSize() : sliceSize;
    frames.push(...sd.push(file.subarray(p, p + k)));
    p += k;
  }
  const fin = sd.finish();
  frames.push(...fin.frames);
  return { frames, fin };
}

function joinFrames(frames, channels) {
  const n = frames.reduce((a, f) => a + f.samples[0].length, 0);
  const out = channelsOf(channels, n);
  let o = 0;
  for (const f of frames) {
    for (let c = 0; c < channels; c++) out[c].set(f.samples[c], o);
    o += f.samples[0].length;
  }
  return out;
}

const base = (bps, channels, extra) => ({ sampleRate: 48000, channels, bitsPerSample: bps, verify: true, ...extra });

// ------------------------------------------------------------------------------------------------ MD5

test("MD5 matches node:crypto for any length and any split, and digestHex() does not end the hash", () => {
  const rand = rng(7);
  for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000, 4096, 100003]) {
    const data = crypto.randomBytes(n);
    const md5 = Flac.createMd5();
    let half = "";
    for (let p = 0; p < n; ) {
      const k = 1 + Math.floor(rand() * 150);
      md5.update(data.subarray(p, p + k));
      p += k;
      if (!half && p >= n / 2) half = md5.digestHex();
    }
    assert.equal(md5.digestHex(), crypto.createHash("md5").update(data).digest("hex"), `n=${n}`);
    if (half) assert.match(half, /^[0-9a-f]{32}$/);
  }
  assert.equal(Flac.createMd5().digestHex(), "d41d8cd98f00b204e9800998ecf8427e");
});

// ------------------------------------------------------------------------------------------------ round trips

test("round trips are exact: 16 and 24 bit, mono and stereo, every edge length, pushes of random sizes", () => {
  const B = 4096;
  for (const bps of [16, 24]) {
    for (const channels of [1, 2]) {
      for (const n of [0, 1, 7, B - 1, B, B + 1, 3 * B + 1234]) {
        const chans = musicLike(n, channels, bps, n + bps + channels);
        const { d, fin } = roundTrip(chans, base(bps, channels), `${bps}-bit ${channels}ch n=${n}`, n + 3);
        assert.equal(fin.totalSamples, n);
        assert.equal(fin.frames, Math.ceil(n / B));
        assert.equal(d.decodedSamples, n);
        assert.equal(d.frames.length, fin.frames);
      }
    }
  }
});

test("signals: silence, DC, full-scale square, extremes, identical and opposite channels, music, noise", () => {
  const n = 5 * 4096 + 333;
  for (const bps of [16, 24]) {
    const max = 2 ** (bps - 1) - 1;
    const min = -max - 1;
    const rand = rng(bps);
    const label = (s) => `${s} (${bps}-bit)`;
    const frames = Math.ceil(n / 4096);
    const raw = n * 2 * (bps / 8);

    const silence = roundTrip(fromFn(n, 2, () => 0), base(bps, 2), label("silence"));
    assert.equal(silence.d.stats.constant, 2 * frames, "silence is CONSTANT subframes");
    assert.ok(silence.fin.audioBytes < frames * 20, `silence is tiny: ${silence.fin.audioBytes} bytes`);

    const dc = roundTrip(fromFn(n, 2, (i, c) => (c ? -12345 : 777)), base(bps, 2), label("DC"));
    assert.equal(dc.d.stats.constant, 2 * frames, "DC is CONSTANT subframes");

    roundTrip(fromFn(n, 2, (i, c) => ((Math.floor(i / 50) + c) & 1 ? max : min)), base(bps, 2), label("square"));
    roundTrip(fromFn(n, 2, () => (rand() < 0.5 ? max : min)), base(bps, 2), label("extremes"));
    roundTrip(fromFn(n, 2, (i) => [max, min, 0, -1, 1, max - 1, min + 1][i % 7]), base(bps, 2), label("pattern"));

    const music = musicLike(n, 1, bps, 5)[0];
    const same = roundTrip([music, music], base(bps, 2), label("identical channels"));
    assert.equal(same.d.stats.independent, 0, "identical channels are coded against a side channel");
    assert.ok(same.d.stats.constant >= frames, "the side channel is a CONSTANT 0");

    const half = music.map((v) => Math.max(v, -max));
    const opposite = roundTrip([half, half.map((v) => -v)], base(bps, 2), label("L = -R"));
    assert.equal(opposite.d.stats.midSide, frames, "L = -R is mid/side");
    assert.ok(opposite.d.stats.constant >= frames && opposite.d.stats.wastedBits >= frames, "mid is 0, side is even");

    roundTrip(musicLike(n, 2, bps, 9), base(bps, 2), label("music"));

    const noise = roundTrip(fromFn(n, 2, () => min + Math.floor(rand() * (max - min + 1))), base(bps, 2), label("noise"));
    assert.ok(noise.fin.audioBytes <= raw * 1.01, `noise: ${noise.fin.audioBytes} bytes for ${raw} of PCM`);
    assert.ok(noise.file.length <= raw * 1.01, `noise file: ${noise.file.length} bytes for ${raw} of PCM`);
  }
});

test("compression: music-like audio is clearly smaller than PCM at 16 and 24 bit", () => {
  const n = 48000 * 10;
  for (const [bps, limit] of [[16, 0.75], [24, 0.85]]) {
    const chans = musicLike(n, 2, bps, 11);
    const { file } = roundTrip(chans, base(bps, 2), `music ${bps}-bit`);
    const ratio = file.length / (n * 2 * (bps / 8));
    console.log(`FLAC ${bps}-bit stereo music-like: ${(ratio * 100).toFixed(1)}% of PCM`);
    assert.ok(ratio < limit, `${bps}-bit ratio ${ratio.toFixed(3)}`);
  }
});

test("encoder features: wasted bits, escapes, 5-bit Rice parameters, LPC orders up to 32, fixed only", () => {
  const n = 4 * 4096;
  // 16-bit material in a 24-bit container: 8 wasted bits in every subframe
  const padded = musicLike(n, 2, 16, 3).map((a) => a.map((v) => v * 256));
  const w = roundTrip(padded, base(24, 2), "wasted bits");
  assert.ok(w.d.stats.wastedBits >= 2 * 4, "wasted bits used");
  const plain = roundTrip(musicLike(n, 2, 16, 3), base(16, 2), "16-bit").fin.audioBytes;
  assert.ok(w.fin.audioBytes < plain * 1.02, `24-bit container: ${w.fin.audioBytes} bytes, 16-bit: ${plain}`);

  // bursts of digital silence inside blocks: zero partitions are cheapest as 0-bit escapes
  const gappy = musicLike(n, 2, 16, 4).map((a) => a.map((v, i) => ((i >> 8) % 3 === 0 ? 0 : v)));
  assert.ok(roundTrip(gappy, base(16, 2), "gappy").d.stats.escapedPartitions > 0, "escape partitions used");

  // loud noisy 24-bit audio: Rice parameters of 15 and more need the 5-bit parameter form
  const loud = musicLike(n, 2, 24, 6, 48000, 0.02);
  assert.ok(roundTrip(loud, base(24, 2), "loud 24-bit").d.stats.rice5 > 0, "5-bit Rice parameters used");

  // a bright tone of 14 slightly inharmonic partials, which a predictor of order 8 cannot follow
  const rich = fromFn(n, 2, (i, c) => {
    let v = 0;
    for (let k = 1; k <= 14; k++) v += Math.sin(2 * Math.PI * 233 * k * (1 + 0.0007 * k * k) * (i / 48000) + c * k) / (k + 2);
    return Math.round(v * 2000000);
  });
  const deep = roundTrip(rich, base(24, 2, { maxLpcOrder: 32 }), "maxLpcOrder 32");
  assert.ok(Math.max(...Object.keys(deep.d.stats.lpcOrders).map(Number)) > 8, "orders above 8 chosen");
  const fixedOnly = roundTrip(musicLike(n, 2, 16, 8), base(16, 2, { maxLpcOrder: 0 }), "fixed only");
  assert.equal(fixedOnly.d.stats.lpc, 0);
  assert.ok(fixedOnly.d.stats.fixed > 0);
});

// ------------------------------------------------------------------------------------------------ header & metadata

test("STREAMINFO written over the provisional one gives the real block / frame sizes, length and MD5", () => {
  const n = 9 * 4096 + 1000;
  const chans = musicLike(n, 2, 24, 21);
  const { file, fin, enc, header } = encodeFile(chans, base(24, 2, { totalSamples: n + 5000 }), 4);
  assert.equal(enc.streamInfoOffset, 4);
  assert.equal(enc.seekTableOffset, -1);
  assert.equal(fin.seekTableBlock, null);
  assert.deepEqual([...header.subarray(0, 4)], [0x66, 0x4c, 0x61, 0x43]);
  // provisional: frame sizes and MD5 unknown, the length as promised
  const provisional = header.subarray(4, 42);
  assert.deepEqual([...provisional.subarray(0, 4)], [0, 0, 0, 34]);
  assert.deepEqual([...provisional.subarray(8, 14)], [0, 0, 0, 0, 0, 0]);
  assert.ok(provisional.subarray(22, 38).every((b) => b === 0));
  assert.equal(Flac.decode(header).totalSamples, n + 5000);
  // final
  assert.equal(fin.streamInfoBlock.length, 38);
  assert.deepEqual([...fin.streamInfoBlock.subarray(0, 4)], [0, 0, 0, 34]);
  const d = Flac.decode(file);
  const sizes = d.frames.map((f) => f.bytes);
  assert.equal(d.minBlockSize, 4096);
  assert.equal(d.maxBlockSize, 4096);
  assert.equal(d.minFrameSize, Math.min(...sizes));
  assert.equal(d.maxFrameSize, Math.max(...sizes));
  assert.equal(d.totalSamples, n);
  assert.equal(fin.totalSamples, n);
  assert.equal(d.md5Hex, md5Of(chans, 24));
  assert.equal(fin.md5Hex, d.md5Hex);
  assert.equal(fin.audioBytes, file.length - d.audioOffset);
  assert.equal(fin.frames, d.frames.length);
  assert.equal(d.audioOffset, header.length);
  assert.equal(d.vendor, "Bhajan Planner FLAC 1.0");
});

test("seek points land on frame starts, spread over the samples actually encoded; spare points are placeholders", () => {
  const n = 20 * 4096 + 777;
  const chans = musicLike(n, 2, 16, 31);
  for (const points of [7, 21, 50]) {
    const { file, fin, enc, header } = encodeFile(chans, base(16, 2, { seekPoints: points, totalSamples: 1 }), points);
    assert.equal(enc.seekTableOffset, 42);
    assert.equal(fin.seekTableBlock.length, 4 + 18 * points);
    assert.deepEqual([...header.subarray(42, 46)], [3, 0, (18 * points) >> 8, (18 * points) & 0xff]);
    const d = Flac.decode(file);
    assert.equal(d.seekPoints.length, points);
    const filled = d.seekPoints.filter((p) => !p.placeholder);
    assert.ok(d.seekPoints.slice(filled.length).every((p) => p.placeholder), "placeholders come last");
    for (const p of filled) {
      const frame = d.frames.find((f) => f.offset === d.audioOffset + p.offset);
      assert.ok(frame, `a frame starts at offset ${p.offset}`);
      assert.equal(frame.firstSample, p.sampleNumber);
      assert.equal(frame.blockSize, p.frameSamples);
    }
    // the points are the frames holding samples i * n / points, once each
    const holding = (t) => d.frames.findIndex((f) => t >= f.firstSample && t < f.firstSample + f.blockSize);
    const targets = Array.from({ length: points }, (_, i) => holding(Math.floor((i * n) / points)));
    const want = [...new Set(targets)].map((i) => d.frames[i].firstSample);
    assert.deepEqual(filled.map((p) => p.sampleNumber), want);
    assert.ok(filled.length >= Math.min(points, d.frames.length - 1));
  }
});

test("tags round-trip as UTF-8, with repeated fields and the vendor string", () => {
  const tags = {
    TITLE: "Śrī Rāma Bhajan",
    DATE: "2026-11-28",
    artist: ["Gandhinagar Bhajan Mandali", "Guest राग"],
    COMMENT: "tabla 🥁 + harmonium",
    EMPTY: "",
    SKIPPED: null
  };
  const { file } = encodeFile(musicLike(3000, 2, 16, 1), base(16, 2, { tags }));
  const d = Flac.decode(file);
  assert.equal(d.tags.TITLE, "Śrī Rāma Bhajan");
  assert.equal(d.tags.DATE, "2026-11-28");
  assert.deepEqual(d.tags.ARTIST, ["Gandhinagar Bhajan Mandali", "Guest राग"]);
  assert.equal(d.tags.COMMENT, "tabla 🥁 + harmonium");
  assert.equal(d.tags.EMPTY, "");
  assert.equal("SKIPPED" in d.tags, false);
  assert.equal(d.vendor, "Bhajan Planner FLAC 1.0");
  assert.throws(() => Flac.createEncoder(base(16, 2, { tags: { "A=B": "x" } })), /tag name/);
});

test("sample-rate header codes: standard codes, then the end-of-header forms, else STREAMINFO only", () => {
  const cases = [
    [44100, 9], [48000, 10], [8000, 4], [16000, 5], [22050, 6], [24000, 7], [32000, 8], [88200, 1],
    [96000, 11], [176400, 2], [192000, 3], [12000, 12], [100000, 12], [37800, 13], [11025, 13], [100010, 14],
    [700001, 0]
  ];
  for (const [rate, code] of cases) {
    const chans = musicLike(5000, 2, 16, rate, rate);
    const { file, header } = encodeFile(chans, base(16, 2, { sampleRate: rate }));
    assert.equal(file[header.length + 2] & 0x0f, code, `${rate} Hz is code ${code}`);
    const d = Flac.decode(file);
    assert.equal(d.sampleRate, rate);
    assertSame(d.samples, chans, `${rate} Hz`);
  }
});

test("block-size header codes, including the 8- and 16-bit end-of-header forms and a short last block", () => {
  const cases = [[192, 1], [576, 2], [1152, 3], [2304, 4], [4608, 5], [256, 8], [512, 9], [1024, 10], [2048, 11],
    [4096, 12], [8192, 13], [16384, 14], [32768, 15], [100, 6], [1000, 7], [65535, 7], [16, 6]];
  for (const [blockSize, code] of cases) {
    const last = Math.min(77, blockSize - 1);
    const chans = musicLike(2 * blockSize + last, 2, 16, blockSize);
    const { file, d } = roundTrip(chans, base(16, 2, { blockSize }), `block ${blockSize}`);
    assert.equal(file[d.frames[0].offset + 2] >> 4, code, `block ${blockSize} is code ${code}`);
    assert.equal(file[d.frames[2].offset + 2] >> 4, 6, "the short last block uses the 8-bit form");
    assert.deepEqual(d.frames.map((f) => f.blockSize), [blockSize, blockSize, last]);
    assert.deepEqual(d.frames.map((f) => f.firstSample), [0, blockSize, 2 * blockSize]);
  }
  const { file, d } = roundTrip(musicLike(4096 + 1000, 1, 16, 1), base(16, 1), "1000-sample last block");
  assert.equal(file[d.frames[1].offset + 2] >> 4, 7, "a 1000-sample last block uses the 16-bit form");
});

test("other bit depths and channel counts (sample size code 0 where no code exists)", () => {
  const sizeCodes = { 4: 0, 8: 1, 10: 0, 12: 2, 14: 0, 16: 4, 20: 5, 24: 6 };
  for (const [bps, code] of Object.entries(sizeCodes).map(([b, c]) => [Number(b), c])) {
    const chans = musicLike(6000, 2, bps, bps);
    const { file, d } = roundTrip(chans, base(bps, 2), `${bps}-bit`);
    assert.equal((file[d.frames[0].offset + 3] >> 1) & 7, code, `${bps}-bit is size code ${code}`);
  }
  for (let channels = 1; channels <= 8; channels++) {
    const { file, d } = roundTrip(musicLike(5000, channels, 16, channels), base(16, channels), `${channels} channels`);
    if (channels !== 2) assert.equal(file[d.frames[0].offset + 3] >> 4, channels - 1);
  }
});

test("bad options and bad samples are refused clearly", () => {
  assert.throws(() => Flac.createEncoder({ sampleRate: 48000, channels: 2 }), /bitsPerSample/);
  assert.throws(() => Flac.createEncoder(base(32, 2)), /bitsPerSample/);
  assert.throws(() => Flac.createEncoder(base(16, 9)), /channels/);
  assert.throws(() => Flac.createEncoder(base(16, 2, { sampleRate: 0 })), /sampleRate/);
  assert.throws(() => Flac.createEncoder(base(16, 2, { blockSize: 8 })), /blockSize/);
  assert.throws(() => Flac.createEncoder(base(16, 2, { maxLpcOrder: 33 })), /maxLpcOrder/);
  const enc = Flac.createEncoder(base(16, 2));
  assert.throws(() => enc.push([new Int32Array([32768]), new Int32Array([0])]), RangeError);
  assert.throws(() => enc.push([new Float32Array([0.5]), new Float32Array([0])]), RangeError);
  assert.throws(() => enc.push([new Int32Array(3), new Int32Array(4)]), /length/);
  assert.throws(() => enc.push([new Int32Array(3)]), /2 channel arrays/);
  enc.push([new Int16Array([1, 2, 3]), [4, 5, 6]]);
  enc.finish();
  assert.throws(() => enc.push([new Int32Array(1), new Int32Array(1)]), /after finish/);
  assert.throws(() => enc.finish(), /already/);
  const verifyOnByDefault = Flac.createEncoder({ sampleRate: 44100, channels: 1, bitsPerSample: 16 });
  verifyOnByDefault.push([musicLike(10000, 1, 16, 2)[0]]);
  assert.ok(verifyOnByDefault.finish().frames === 3);
});

// ------------------------------------------------------------------------------------------------ stream decoder

test("the stream decoder gives the same samples for slices of any size, 1-byte slices included", () => {
  const chans = musicLike(3 * 4096 + 500, 2, 24, 41);
  const { file } = encodeFile(chans, base(24, 2, { seekPoints: 3, tags: { TITLE: "x" } }));
  const whole = Flac.decode(file);
  const rand = rng(5);
  for (const slices of [() => 1 + Math.floor(rand() * 5000), 7, 65536, file.length]) {
    const { frames, fin } = streamDecode(file, slices);
    assertSame(joinFrames(frames, 2), chans, "stream");
    assert.equal(fin.ok, true);
    assert.equal(fin.decodedSamples, chans[0].length);
    assert.equal(fin.totalSamples, chans[0].length);
    assert.equal(fin.md5Hex, whole.md5Hex);
    assert.deepEqual(fin.tags, { TITLE: "x" });
    assert.equal(fin.seekPoints.length, 3);
    assert.deepEqual(frames.map((f) => f.firstSample), whole.frames.map((f) => f.firstSample));
    assert.deepEqual(frames.map((f) => f.byteOffset), whole.frames.map((f) => f.offset));
    assert.deepEqual(frames.map((f) => f.byteLength), whole.frames.map((f) => f.bytes));
  }
  const short = musicLike(2500, 2, 16, 42);
  const { file: small } = encodeFile(short, base(16, 2, { blockSize: 1024 }));
  const one = streamDecode(small, 1);
  assertSame(joinFrames(one.frames, 2), short, "1-byte slices");
  assert.equal(one.fin.ok, true);
  // a header that was never patched: the file decodes, but ok is false (unknown MD5 and length)
  const enc = Flac.createEncoder(base(16, 2));
  const unpatched = Buffer.concat([enc.headerBytes(), enc.push(short), enc.finish().bytes]);
  const u = streamDecode(unpatched, 999);
  assertSame(joinFrames(u.frames, 2), short, "unpatched");
  assert.equal(u.fin.ok, false);
});

test("corruption is caught: a flipped bit fails the CRC, a cut file is reported, garbage is refused", () => {
  const chans = musicLike(4 * 4096, 2, 16, 51);
  const { file } = encodeFile(chans, base(16, 2));
  const d = Flac.decode(file);
  const f = d.frames[1];
  const flip = (pos, bit) => {
    const copy = Uint8Array.from(file);
    copy[pos] ^= 1 << bit;
    return copy;
  };
  assert.throws(() => Flac.decode(flip(f.offset + f.bytes - 3, 0)), /CRC-16/);
  assert.throws(() => Flac.decode(flip(f.offset + 3, 4)), /CRC-8/);
  assert.throws(() => Flac.decode(flip(f.offset, 1)), /sync/);
  const rand = rng(9);
  for (let k = 0; k < 60; k++) {
    const pos = d.audioOffset + Math.floor(rand() * (file.length - d.audioOffset));
    const bad = flip(pos, Math.floor(rand() * 8));
    assert.throws(() => Flac.decode(bad), /^Error: FLAC: /, `flip at ${pos}`);
    assert.throws(() => streamDecode(bad, 4000), /^Error: FLAC: /, `stream, flip at ${pos}`);
  }
  assert.throws(() => Flac.decode(file.subarray(0, file.length - 10)), /ends inside the frame/);
  assert.throws(() => streamDecode(file.subarray(0, file.length - 10), 333), /ends inside the frame/);
  assert.throws(() => Flac.decode(file.subarray(0, 30)), /metadata/);
  assert.throws(() => Flac.decode(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0])), /not a FLAC stream/);
  assert.throws(() => streamDecode(Uint8Array.from([0x49, 0x44, 0x33, 3, 0]), 2), /not a FLAC stream/);
});

// ------------------------------------------------------------------------------------------------ crafted streams

// A small FLAC writer for decoder tests, separate from the module's encoder (BigInt maths, one bit at a time):
// it makes what our encoder never does.
class Bits {
  constructor() {
    this.out = [];
    this.cur = 0;
    this.n = 0;
  }
  bit(b) {
    this.cur = (this.cur << 1) | b;
    if (++this.n === 8) {
      this.out.push(this.cur);
      this.cur = 0;
      this.n = 0;
    }
  }
  put(value, bits) {
    const v = BigInt.asUintN(bits, BigInt(value));
    for (let i = bits - 1; i >= 0; i--) this.bit(Number((v >> BigInt(i)) & 1n));
  }
  unary(q) {
    for (let i = 0; i < q; i++) this.bit(0);
    this.bit(1);
  }
  align() {
    while (this.n) this.bit(0);
  }
  bytes() {
    return Uint8Array.from(this.out);
  }
}

function bitCrc(bytes, width, poly) {
  const top = 1 << (width - 1);
  const mask = (1 << width) - 1;
  let c = 0;
  for (const b of bytes) {
    c ^= b << (width - 8);
    for (let k = 0; k < 8; k++) c = c & top ? ((c << 1) ^ poly) & mask : (c << 1) & mask;
  }
  return c;
}

function codedNumber(v) {
  if (v < 0x80) return [v];
  const len = v < 0x800 ? 2 : v < 0x10000 ? 3 : v < 0x200000 ? 4 : v < 0x4000000 ? 5 : v < 0x80000000 ? 6 : 7;
  const out = [];
  let x = BigInt(v);
  for (let i = 0; i < len - 1; i++) {
    out.unshift(0x80 | Number(x & 63n));
    x >>= 6n;
  }
  out.unshift(((0xff00 >> len) & 0xff) | Number(x));
  return out;
}

function riceK(values, kmax) {
  const mean = values.reduce((a, r) => a + Number(r < 0n ? -2n * r - 1n : 2n * r), 0) / Math.max(1, values.length);
  return Math.min(kmax, Math.max(0, Math.floor(Math.log2(mean + 1))));
}

// res: BigInt residuals indexed like the samples (res[order..n)); escapes: { partition: raw bits }
function putResidual(h, res, n, order, { method = 0, partitionOrder = 0, escapes = {} } = {}) {
  h.put(method, 2);
  h.put(partitionOrder, 4);
  const size = n >> partitionOrder;
  for (let p = 0, i = order; p < 1 << partitionOrder; p++) {
    const part = res.slice(i, (p + 1) * size);
    i = (p + 1) * size;
    if (p in escapes) {
      h.put(method ? 31 : 15, method ? 5 : 4);
      h.put(escapes[p], 5);
      for (const r of part) h.put(r, escapes[p]);
      continue;
    }
    const k = riceK(part, method ? 30 : 14);
    h.put(k, method ? 5 : 4);
    for (const r of part) {
      const u = r < 0n ? -2n * r - 1n : 2n * r;
      h.unary(Number(u >> BigInt(k)));
      h.put(u & ((1n << BigInt(k)) - 1n), k);
    }
  }
}

const BINOMIAL = [[], [1n], [2n, -1n], [3n, -3n, 1n], [4n, -6n, 4n, -1n]];

// sf: { type, bits (sample size of this subframe), wasted, x: BigInt samples, order, coefs, precision, shift, residual }
function putSubframe(h, sf, n) {
  const w = BigInt(sf.wasted || 0);
  const y = sf.x.map((v) => v >> w);
  const bits = sf.bits - (sf.wasted || 0);
  const typeCode = { constant: 0, verbatim: 1, fixed: 8 + (sf.order || 0), lpc: 31 + (sf.order || 0) }[sf.type];
  h.put(0, 1);
  h.put(typeCode, 6);
  if (sf.wasted) {
    h.put(1, 1);
    h.unary(sf.wasted - 1);
  } else {
    h.put(0, 1);
  }
  if (sf.type === "constant") return h.put(y[0], bits);
  if (sf.type === "verbatim") return y.forEach((v) => h.put(v, bits));
  for (let i = 0; i < sf.order; i++) h.put(y[i], bits);
  const res = y.map((v, i) => {
    if (i < sf.order) return 0n;
    if (sf.type === "fixed") return v - BINOMIAL[sf.order].reduce((a, c, j) => a + c * y[i - 1 - j], 0n);
    return v - (sf.coefs.reduce((a, c, j) => a + BigInt(c) * y[i - 1 - j], 0n) >> BigInt(sf.shift));
  });
  if (sf.type === "lpc") {
    h.put(sf.precision - 1, 4);
    h.put(sf.shift, 5);
    for (const c of sf.coefs) h.put(c, sf.precision);
  }
  putResidual(h, res, n, sf.order, sf.residual);
}

// frame: { variable, number, blockSize, bsCode, rate: [code, extraValue, extraBits], chCode, sizeCode, subframes }
function craftFrame(fr) {
  const h = new Bits();
  h.put(fr.variable ? 0xfff9 : 0xfff8, 16);
  h.put(fr.bsCode, 4);
  h.put(fr.rate ? fr.rate[0] : 0, 4);
  h.put(fr.chCode, 4);
  h.put(fr.sizeCode || 0, 3);
  h.put(0, 1);
  for (const b of codedNumber(fr.number)) h.put(b, 8);
  if (fr.bsCode === 6) h.put(fr.blockSize - 1, 8);
  if (fr.bsCode === 7) h.put(fr.blockSize - 1, 16);
  if (fr.rate && fr.rate[2]) h.put(fr.rate[1], fr.rate[2]);
  h.put(bitCrc(h.bytes(), 8, 0x07), 8);
  for (const sf of fr.subframes) putSubframe(h, sf, fr.blockSize);
  h.align();
  const crc = bitCrc(h.bytes(), 16, 0x8005);
  return Uint8Array.from([...h.bytes(), crc >> 8, crc & 0xff]);
}

function metaBlock(type, data, last) {
  return Uint8Array.from([(last ? 0x80 : 0) | type, data.length >> 16, (data.length >> 8) & 0xff, data.length & 0xff, ...data]);
}

function craftStream({ rate, channels, bps, minBlock, maxBlock, total, md5, frames, extra = [] }) {
  const si = new Bits();
  si.put(minBlock, 16);
  si.put(maxBlock, 16);
  si.put(0, 24);
  si.put(0, 24);
  si.put(rate, 20);
  si.put(channels - 1, 3);
  si.put(bps - 1, 5);
  si.put(total, 36);
  for (const b of Buffer.from(md5, "hex")) si.put(b, 8);
  const blocks = [metaBlock(0, si.bytes(), extra.length === 0), ...extra.map((e, i) => metaBlock(e.type, e.data, i === extra.length - 1))];
  return Buffer.concat([Buffer.from("fLaC"), ...blocks, ...frames]);
}

const big = (arr) => Array.from(arr, (v) => BigInt(v));

test("decoder: 32-bit audio with a 33-bit side channel, every stereo mode, LPC order 32, wide Rice, escapes", () => {
  const n = 1024;
  const rand = rng(77);
  // smooth 32-bit channels near full scale, so the side channel needs 33 bits
  const L = fromFn(n, 1, (i) => Math.round(2147483000 * Math.sin(i * 0.013)) - (i % 3))[0];
  const R = fromFn(n, 1, (i) => Math.round(-2147483000 * Math.sin(i * 0.013 + 0.02)) + (i % 5))[0];
  const Lb = big(L);
  const Rb = big(R);
  const mid = Lb.map((l, i) => (l + Rb[i]) >> 1n);
  const side = Lb.map((l, i) => l - Rb[i]);
  // an order-32 predictor: 2x[i-1] - x[i-2] at shift 12, plus small taps
  const coefs = [8192, -4096, ...Array.from({ length: 30 }, () => Math.floor(rand() * 7) - 3)];
  const frames = [
    craftFrame({ number: 0, blockSize: n, bsCode: 10, rate: [11], chCode: 10, sizeCode: 7, subframes: [
      { type: "lpc", bits: 32, x: mid, order: 32, coefs, precision: 15, shift: 12, residual: { method: 1, partitionOrder: 2 } },
      { type: "verbatim", bits: 33, x: side }
    ] }),
    craftFrame({ number: 1, blockSize: n, bsCode: 10, rate: [11], chCode: 8, sizeCode: 7, subframes: [
      { type: "fixed", bits: 32, x: Lb, order: 2, residual: { method: 1, partitionOrder: 3, escapes: { 1: 31 } } },
      { type: "fixed", bits: 33, x: side, order: 3, residual: { partitionOrder: 1, escapes: { 0: 30 } } }
    ] }),
    craftFrame({ number: 2, blockSize: n, bsCode: 10, rate: [11], chCode: 9, sizeCode: 0, subframes: [
      { type: "fixed", bits: 33, x: side, order: 4, residual: { method: 1, partitionOrder: 8 } },
      { type: "lpc", bits: 32, x: Rb, order: 1, coefs: [16383], precision: 15, shift: 14, residual: { method: 1 } }
    ] })
  ];
  const want = [new Int32Array(3 * n), new Int32Array(3 * n)];
  for (let f = 0; f < 3; f++) {
    want[0].set(L, f * n);
    want[1].set(R, f * n);
  }
  const md5 = md5Of(want, 32);
  const file = craftStream({ rate: 96000, channels: 2, bps: 32, minBlock: n, maxBlock: n, total: 3 * n, md5, frames });
  const d = Flac.decode(file);
  assertSame(d.samples, want, "32-bit");
  assert.equal(d.computedMd5Hex, md5);
  assert.deepEqual([d.stats.midSide, d.stats.leftSide, d.stats.rightSide], [1, 1, 1]);
  assert.equal(d.stats.lpcOrders[32], 1);
  assert.ok(d.stats.escapedPartitions >= 2 && d.stats.rice5 >= 3);
  const s = streamDecode(file, 333);
  assertSame(joinFrames(s.frames, 2), want, "32-bit stream");
  assert.equal(s.fin.ok, true);
});

test("decoder: variable block sizes, every end-of-header code, LPC orders 1-31, wasted bits, unknown metadata", () => {
  const sizes = [1000, 777, 256, 100, 4096, 192, 576, 16];
  const rate48k = [[10], [12, 48, 8], [13, 48000, 16], [14, 4800, 16], [0]];
  const total = sizes.reduce((a, b) => a + b, 0);
  const src = musicLike(total, 2, 20, 99);
  const frames = [];
  let at = 0;
  sizes.forEach((n, f) => {
    const L = big(src[0].subarray(at, at + n));
    const R = big(src[1].subarray(at, at + n));
    const evenR = R.map((v) => (v >> 3n) << 3n); // three wasted bits
    for (let i = 0; i < n; i++) src[1][at + i] = Number(evenR[i]);
    const lpcOrder = [1, 5, 12, 31, 2, 7, 3, 6][f];
    const coefs = Array.from({ length: lpcOrder }, (_, j) => (j === 0 ? 1800 : j === 1 ? -900 : (j % 3) - 1));
    const bsCode = { 1000: 7, 777: 7, 256: 8, 100: 6, 4096: 12, 192: 1, 576: 2, 16: 6 }[n];
    frames.push(craftFrame({
      variable: true,
      number: at,
      blockSize: n,
      bsCode,
      rate: rate48k[f % rate48k.length],
      chCode: 1,
      sizeCode: f % 2 ? 0 : 5,
      subframes: [
        { type: "lpc", bits: 20, x: L, order: lpcOrder, coefs, precision: 12, shift: 10, residual: { partitionOrder: n % 2 ? 0 : 1 } },
        { type: f % 2 ? "fixed" : "verbatim", bits: 20, wasted: 3, x: evenR, order: f % 5, residual: { escapes: { 0: 24 } } }
      ]
    }));
    at += n;
  });
  // one more frame far into the stream: a 7-byte coded sample number
  const tail = big(musicLike(64, 1, 20, 5)[0]);
  frames.push(craftFrame({ variable: true, number: 2 ** 35 + 3, blockSize: 64, bsCode: 6, rate: [10], chCode: 1, sizeCode: 5, subframes: [
    { type: "constant", bits: 20, x: tail.map(() => -5n) },
    { type: "fixed", bits: 20, x: tail, order: 0, residual: { partitionOrder: 6 } }
  ] }));
  const want = [new Int32Array(total + 64), new Int32Array(total + 64)];
  want[0].set(src[0]);
  want[1].set(src[1]);
  want[0].fill(-5, total);
  want[1].set(tail.map(Number), total);
  const md5 = md5Of(want, 20);
  const extra = [
    { type: 1, data: new Uint8Array(100) }, // PADDING
    { type: 2, data: Uint8Array.from(Buffer.from("TEST some application data")) }, // APPLICATION
    { type: 6, data: crypto.randomBytes(300) }, // PICTURE (not parsed)
    { type: 99, data: crypto.randomBytes(17) }, // reserved
    { type: 4, data: Uint8Array.from([3, 0, 0, 0, 0x61, 0x62, 0x63, 1, 0, 0, 0, 5, 0, 0, 0, 0x6b, 0x3d, 0x76, 0x61, 0x6c]) }
  ];
  const file = craftStream({ rate: 48000, channels: 2, bps: 20, minBlock: 16, maxBlock: 4096, total: total + 64, md5, frames, extra });
  const d = Flac.decode(file);
  assertSame(d.samples, want, "variable");
  assert.equal(d.computedMd5Hex, md5);
  assert.equal(d.vendor, "abc");
  assert.deepEqual(d.tags, { K: "val" });
  assert.equal(d.stats.variableBlocks, sizes.length + 1);
  assert.ok(d.stats.wastedBits >= sizes.length);
  assert.deepEqual(d.frames.map((f) => f.firstSample), [...sizes.map((_, i) => sizes.slice(0, i).reduce((a, b) => a + b, 0)), 2 ** 35 + 3]);
  assert.deepEqual(d.frames.map((f) => f.blockSize), [...sizes, 64]);
  const s = streamDecode(file, 1);
  assertSame(joinFrames(s.frames, 2), want, "variable, 1-byte slices");
  assert.equal(s.fin.ok, true);
});

test("decoder: eight channels of 4-bit audio (sizes from STREAMINFO), and bad frames are refused", () => {
  const n = 300;
  const rand = rng(3);
  const chans = fromFn(n, 8, (i, c) => (c === 0 ? 7 : c === 1 ? -8 : Math.floor(rand() * 16) - 8) & (c === 7 ? -2 : -1));
  const subframes = chans.map((ch, c) => {
    const x = big(ch);
    if (c < 2) return { type: "constant", bits: 4, x };
    if (c === 7) return { type: "verbatim", bits: 4, wasted: 1, x };
    return { type: c % 2 ? "verbatim" : "fixed", bits: 4, x, order: c - 2, residual: { escapes: { 0: 9 } } };
  });
  const frame = { number: 0, blockSize: n, bsCode: 7, chCode: 7, sizeCode: 0, subframes };
  const md5 = md5Of(chans, 4);
  const file = craftStream({ rate: 8000, channels: 8, bps: 4, minBlock: n, maxBlock: n, total: n, md5, frames: [craftFrame(frame)] });
  const d = Flac.decode(file);
  assertSame(d.samples, chans, "8 x 4-bit");
  assert.equal(d.computedMd5Hex, md5);
  const bad = (patch, pattern) => {
    const f = { ...frame, ...patch };
    const stream = craftStream({ rate: 8000, channels: 8, bps: 4, minBlock: n, maxBlock: n, total: n, md5, frames: [craftFrame(f)] });
    assert.throws(() => Flac.decode(stream), pattern);
  };
  bad({ bsCode: 0 }, /reserved block size/);
  bad({ chCode: 11 }, /reserved channel assignment/);
  bad({ chCode: 1 }, /2 channels, STREAMINFO says 8/);
  bad({ sizeCode: 3 }, /reserved sample size/);
  bad({ subframes: [{ type: "lpc", bits: 4, x: big(chans[2]), order: 2, coefs: [1, 0], precision: 3, shift: -1 }, ...subframes.slice(1)] }, /negative LPC shift/);
  bad({ subframes: [{ type: "fixed", bits: 4, x: big(chans[2]), order: 1, residual: { partitionOrder: 3 } }, ...subframes.slice(1)] }, /partition order/);
  const noInfo = Buffer.concat([Buffer.from("fLaC"), metaBlock(1, new Uint8Array(4), true)]);
  assert.throws(() => Flac.decode(noInfo), /first metadata block is not STREAMINFO/);
});

// ------------------------------------------------------------------------------------------------ worker

test("the worker speaks its protocol: header, data + encoded per chunk, done; errors come back as messages", () => {
  const source = fs.readFileSync(path.join(__dirname, "../public/js/live-stream-flac-worker.js"), "utf8");
  const posted = [];
  const self = { postMessage: (msg, transfer) => posted.push({ msg, transfer }) };
  const importScripts = (url) => {
    assert.match(url, /^\/js\/live-stream-flac\.js\?v=/);
    self.LiveStreamFlac = Flac;
  };
  new Function("self", "importScripts", source)(self, importScripts);
  const send = (data) => self.onmessage({ data });

  const n = 7 * 4096 + 99;
  const chans = musicLike(n, 2, 24, 61);
  const tags = { TITLE: "Śrī Rāma Bhajan", DATE: "2026-11-28" };
  send({ type: "init", sampleRate: 48000, channels: 2, bitsPerSample: 24, totalSamples: n, tags, seekPoints: 4, verify: true });
  const header = posted.shift();
  assert.equal(header.msg.type, "header");
  assert.deepEqual(header.transfer, [header.msg.bytes.buffer]);
  const parts = [header.msg.bytes];
  let chunks = 0;
  for (let off = 0; off < n; off += 3000) {
    send({ type: "encode", channels: chans.map((a) => a.slice(off, off + 3000)) });
    chunks++;
  }
  for (const { msg, transfer } of posted.splice(0)) {
    if (msg.type === "data") {
      assert.ok(msg.bytes.length > 0);
      assert.deepEqual(transfer, [msg.bytes.buffer]);
      parts.push(msg.bytes);
    } else {
      assert.equal(msg.type, "encoded");
      chunks--;
    }
  }
  assert.equal(chunks, 0, "one encoded per encode message");
  send({ type: "finish" });
  const done = posted.shift().msg;
  assert.equal(done.type, "done");
  assert.equal(done.totalSamples, n);
  assert.equal(done.frames, 8);
  parts.push(done.bytes);
  const file = Buffer.concat(parts);
  assert.equal(done.audioBytes, file.length - header.msg.bytes.length);
  file.set(done.streamInfoBlock, header.msg.streamInfoOffset);
  file.set(done.seekTableBlock, header.msg.seekTableOffset);
  const d = Flac.decode(file);
  assertSame(d.samples, chans, "worker");
  assert.equal(d.md5Hex, done.md5Hex);
  assert.equal(d.computedMd5Hex, done.md5Hex);
  assert.equal(d.tags.TITLE, tags.TITLE);
  assert.equal(d.seekPoints.filter((p) => !p.placeholder).length, 4);

  send({ type: "encode", channels: [new Int32Array(1), new Int32Array(1)] });
  assert.deepEqual(posted.shift().msg, { type: "error", message: "FLAC worker: encode before init" });
  send({ type: "init", sampleRate: 48000, channels: 2, bitsPerSample: 16 });
  posted.shift();
  send({ type: "encode", channels: [new Int32Array([40000]), new Int32Array([0])] });
  const err = posted.shift().msg;
  assert.equal(err.type, "error");
  assert.match(err.message, /16-bit integer/);
});

// ------------------------------------------------------------------------------------------------ speed

test("speed: a minute of 48 kHz 24-bit stereo encodes and decodes many times faster than real time", () => {
  const seconds = 60;
  const n = 48000 * seconds;
  const chans = musicLike(n, 2, 24, 71);
  const piece = 48000; // the export hands the worker a second at a time
  const encode = (verify) => {
    const t0 = performance.now();
    const enc = Flac.createEncoder({ sampleRate: 48000, channels: 2, bitsPerSample: 24, totalSamples: n, verify });
    const parts = [enc.headerBytes()];
    for (let off = 0; off < n; off += piece) parts.push(enc.push(chans.map((a) => a.subarray(off, off + piece))));
    const fin = enc.finish();
    parts.push(fin.bytes);
    const ms = performance.now() - t0;
    const file = Buffer.concat(parts);
    file.set(fin.streamInfoBlock, enc.streamInfoOffset);
    return { file, ms };
  };
  const off = encode(false);
  const on = encode(true);
  assert.deepEqual(on.file, off.file, "verify does not change the output");
  const t0 = performance.now();
  const d = Flac.decode(off.file);
  const decodeMs = performance.now() - t0;
  assert.equal(d.computedMd5Hex, d.md5Hex);
  assertSame(d.samples, chans, "speed run");
  const x = (ms) => ((seconds * 1000) / ms).toFixed(0);
  console.log(
    `FLAC 60 s 48 kHz 24-bit stereo: encode ${x(off.ms)}x realtime (verify off, ${off.ms.toFixed(0)} ms), ` +
      `${x(on.ms)}x (verify on, ${on.ms.toFixed(0)} ms), decode ${x(decodeMs)}x (${decodeMs.toFixed(0)} ms), ` +
      `${((off.file.length / (n * 6)) * 100).toFixed(1)}% of PCM`
  );
  speedFloor(off.ms < (seconds * 1000) / 10, `verify-off encode took ${off.ms.toFixed(0)} ms for ${seconds} s`);
});
