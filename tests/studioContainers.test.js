// The studio's binary helpers (public/js/live-stream-containers.js). SHA-256 is checked against node:crypto;
// the MP3 frame splitter runs on synthetic streams (ID3 tags, garbage, odd push sizes) and on real lamejs
// output; the Xing / Info frame an encoder puts first is told from audio frames.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const Containers = require("../public/js/live-stream-containers");

// Deterministic pseudo-random numbers (xorshift32), so that a failure replays.
function makeRandom(seed) {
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
const randomInt = (rand, lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
function randomBytes(rand, n, max = 255) {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = Math.floor(rand() * (max + 1));
  return b;
}
const sha256Node = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const same = (a, b) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b));

// ---------------------------------------------------------------- SHA-256

test("SHA-256 matches node:crypto around the block and padding boundaries", () => {
  const rand = makeRandom(1);
  for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000, 4096]) {
    const data = randomBytes(rand, n);
    assert.equal(
      Containers.createSha256().update(data).digestHex(),
      sha256Node(data),
      `${n} bytes`
    );
  }
  // The FIPS 180-4 examples
  const abc = Containers.createSha256().update(Buffer.from("abc")).digestHex();
  assert.equal(abc, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const empty = Containers.createSha256().digestHex();
  assert.equal(empty, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("SHA-256 takes ArrayBuffers and any view; digestHex() is final", () => {
  const data = randomBytes(makeRandom(2), 1000);
  const h = Containers.createSha256();
  h.update(data.buffer.slice(0, 100));
  h.update(new DataView(data.buffer, 100, 300));
  h.update(new Uint16Array(data.buffer, 400, 100)); // its 200 bytes, whatever the element type
  h.update(Buffer.from(data.buffer, 600, 400));
  const hex = h.digestHex();
  assert.equal(hex, sha256Node(data));
  assert.equal(h.digestHex(), hex);
  assert.throws(() => h.update(new Uint8Array(1)), /after digestHex/);
  assert.throws(() => Containers.createSha256().update("text"), TypeError);
});

test("SHA-256 over random update slicing, empty updates included", () => {
  for (let seed = 1; seed <= 25; seed++) {
    const rand = makeRandom(seed * 7919);
    const data = randomBytes(rand, randomInt(rand, 0, 6000));
    const h = Containers.createSha256();
    let o = 0;
    while (o < data.length) {
      if (rand() < 0.15) h.update(new Uint8Array(0));
      const n = Math.min(
        data.length - o,
        rand() < 0.5 ? randomInt(rand, 0, 70) : randomInt(rand, 0, 900)
      );
      h.update(data.subarray(o, o + n));
      o += n;
    }
    h.update(data.subarray(data.length));
    assert.equal(h.digestHex(), sha256Node(data), `seed ${seed}`);
  }
});

test("SHA-256 of a 64 MB stream fed in 4 MB slices, with its throughput", (t) => {
  const MB = 1024 * 1024;
  const data = crypto.randomBytes(64 * MB);
  Containers.createSha256()
    .update(data.subarray(0, 8 * MB))
    .digestHex(); // let V8 optimise first
  const h = Containers.createSha256();
  const t0 = process.hrtime.bigint();
  for (let o = 0; o < data.length; o += 4 * MB) h.update(data.subarray(o, o + 4 * MB));
  const hex = h.digestHex();
  const mbPerSecond = 64 / (Number(process.hrtime.bigint() - t0) / 1e9);
  t.diagnostic(`SHA-256 throughput: ${mbPerSecond.toFixed(0)} MB/s`);
  assert.equal(hex, sha256Node(data));
  assert.ok(mbPerSecond >= 50, `${mbPerSecond.toFixed(1)} MB/s`);
});

// ---------------------------------------------------------------- MP3

const MPEG_VERSION_BITS = { 1: 3, 2: 2, 2.5: 0 };
const KBPS = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
};
const RATES = { 1: [44100, 48000, 32000], 2: [22050, 24000, 16000], 2.5: [11025, 12000, 8000] };

// A Layer III frame with a valid header and random contents.
function mp3Frame(rand, { version, kbps, sampleRate, padding = 0, mono = false }) {
  const mpeg1 = version === 1;
  const bitrateIndex = KBPS[mpeg1 ? 1 : 2].indexOf(kbps);
  const rateIndex = RATES[version].indexOf(sampleRate);
  assert.ok(bitrateIndex > 0 && rateIndex >= 0, "a valid combination");
  const length = Math.floor(((mpeg1 ? 144000 : 72000) * kbps) / sampleRate) + padding;
  const bytes = randomBytes(rand, length);
  bytes[0] = 0xff;
  bytes[1] = 0xe0 | (MPEG_VERSION_BITS[version] << 3) | (1 << 1) | 1; // Layer III, no CRC
  bytes[2] = (bitrateIndex << 4) | (rateIndex << 2) | (padding << 1);
  bytes[3] = (mono ? 3 : 1) << 6; // mono or joint stereo, no emphasis
  return {
    bytes,
    samples: mpeg1 ? 1152 : 576,
    sampleRate,
    bitrateKbps: kbps,
    channels: mono ? 1 : 2,
    padding
  };
}

function mp3Stream(rand, count, version, sampleRate, mono) {
  const table = KBPS[version === 1 ? 1 : 2];
  return Array.from({ length: count }, () =>
    mp3Frame(rand, {
      version,
      sampleRate,
      mono,
      kbps: table[randomInt(rand, 1, 14)],
      padding: randomInt(rand, 0, 1)
    })
  );
}

// Feeds `stream` in whole or in random slices (many of 1 byte) and returns every frame.
function split(stream, rand) {
  const splitter = Containers.createMp3FrameSplitter();
  const out = [];
  let o = 0;
  while (o < stream.length) {
    let n = stream.length;
    if (rand) {
      const r = rand();
      n = r < 0.25 ? 1 : r < 0.5 ? randomInt(rand, 2, 9) : randomInt(rand, 10, 2500);
    }
    out.push(...splitter.push(stream.subarray(o, o + n)));
    o += n;
  }
  out.push(...splitter.flush());
  return out;
}

function assertFrames(got, want, label) {
  assert.equal(got.length, want.length, `${label}: frame count`);
  got.forEach((f, i) => {
    const { bytes, ...fields } = f;
    const { bytes: wantBytes, ...wantFields } = want[i];
    assert.deepEqual(fields, wantFields, `${label}: frame ${i}`);
    assert.ok(same(bytes, wantBytes), `${label}: bytes of frame ${i}`);
  });
}

const joined = (parts) => Buffer.concat(parts.map((p) => (p.bytes ? p.bytes : p)));

test("MP3 splitter: MPEG-1, 2 and 2.5 at every sample rate, mono and stereo, with padding", () => {
  const rand = makeRandom(21);
  assert.equal(mp3Frame(rand, { version: 1, kbps: 128, sampleRate: 44100 }).bytes.length, 417);
  assert.equal(
    mp3Frame(rand, { version: 1, kbps: 128, sampleRate: 44100, padding: 1 }).bytes.length,
    418
  );
  assert.equal(mp3Frame(rand, { version: 1, kbps: 320, sampleRate: 48000 }).bytes.length, 960);
  assert.equal(mp3Frame(rand, { version: 2, kbps: 64, sampleRate: 24000 }).bytes.length, 192);
  assert.equal(mp3Frame(rand, { version: 2.5, kbps: 8, sampleRate: 8000 }).bytes.length, 72);
  for (const version of [1, 2, 2.5]) {
    for (const sampleRate of RATES[version]) {
      for (const mono of [false, true]) {
        const frames = mp3Stream(rand, 40, version, sampleRate, mono);
        const label = `MPEG-${version} ${sampleRate} Hz ${mono ? "mono" : "stereo"}`;
        assertFrames(split(joined(frames)), frames, label);
        assertFrames(split(joined(frames), rand), frames, label + " (sliced)");
      }
    }
  }
});

// An ID3v2 tag whose body holds a pair of MP3-looking headers that would pass the next-header check.
function id3v2(rand, bodySize, footer) {
  const body = randomBytes(rand, bodySize);
  const fake = mp3Frame(rand, { version: 1, kbps: 32, sampleRate: 44100 }).bytes; // 104 bytes
  body.set(fake, 20);
  body.set(fake.subarray(0, 4), 20 + fake.length);
  const size = [
    (bodySize >> 21) & 0x7f,
    (bodySize >> 14) & 0x7f,
    (bodySize >> 7) & 0x7f,
    bodySize & 0x7f
  ];
  const head = Uint8Array.from([0x49, 0x44, 0x33, footer ? 4 : 3, 0, footer ? 0x10 : 0, ...size]);
  const foot = footer
    ? Uint8Array.from([0x33, 0x44, 0x49, 4, 0, 0x10, ...size])
    : new Uint8Array(0);
  return Buffer.concat([head, body, foot]);
}

test("MP3 splitter skips ID3v2 tags at the start (with and without a footer), in any push sizes", () => {
  for (let seed = 1; seed <= 6; seed++) {
    const rand = makeRandom(100 + seed);
    const frames = mp3Stream(rand, 30, 1, 44100, false);
    const tags =
      seed % 2 ? [id3v2(rand, 3000, false)] : [id3v2(rand, 700, true), id3v2(rand, 200, false)];
    const stream = Buffer.concat([...tags, joined(frames)]);
    assertFrames(split(stream), frames, `seed ${seed}`);
    assertFrames(split(stream, rand), frames, `seed ${seed} (sliced)`);
  }
});

test("MP3 splitter resynchronises after garbage only where two headers agree", () => {
  const rand = makeRandom(31);
  const a = mp3Stream(rand, 20, 1, 48000, false);
  const b = mp3Stream(rand, 20, 1, 48000, false);
  const garbage = randomBytes(rand, 3000, 0xfe); // no 0xff of its own
  // A lone valid header (its successor would be inside the garbage), a header whose successor is another
  // MPEG version, a broken sync, a run of 0xff bytes
  garbage.set(
    mp3Frame(rand, { version: 1, kbps: 128, sampleRate: 48000 }).bytes.subarray(0, 4),
    40
  );
  const mpeg1 = mp3Frame(rand, { version: 1, kbps: 32, sampleRate: 48000 }).bytes; // 96 bytes
  garbage.set(mpeg1.subarray(0, 4), 900);
  garbage.set(
    mp3Frame(rand, { version: 2, kbps: 8, sampleRate: 24000 }).bytes.subarray(0, 4),
    900 + 96
  );
  garbage.set([0xff, 0xe2, 0x00, 0x00], 1500);
  garbage.set([0xff, 0xff, 0xff, 0xff, 0xff], 2000);
  const id3v1 = Buffer.concat([Buffer.from("TAG"), Buffer.alloc(125, 0x20)]);
  const stream = Buffer.concat([joined(a), garbage, joined(b), id3v1]);
  assertFrames(split(stream), [...a, ...b], "whole");
  for (let i = 0; i < 4; i++) assertFrames(split(stream, rand), [...a, ...b], `sliced ${i}`);
});

test("MP3 splitter: free format and reserved fields are not frames; edge frames at the ends", () => {
  const rand = makeRandom(41);
  const variant = (patch) => {
    const frames = mp3Stream(rand, 10, 1, 44100, false);
    for (const f of frames) patch(f.bytes);
    return joined(frames);
  };
  assert.deepEqual(split(variant((p) => (p[2] &= 0x0f))), [], "free format (bitrate index 0)");
  assert.deepEqual(split(variant((p) => (p[2] |= 0xf0))), [], "bitrate index 15");
  assert.deepEqual(split(variant((p) => (p[2] |= 0x0c))), [], "sample-rate index 3");
  assert.deepEqual(
    split(variant((p) => (p[1] = (p[1] & ~0x18) | 0x08))),
    [],
    "reserved MPEG version"
  );
  assert.deepEqual(split(variant((p) => (p[1] = (p[1] & ~0x06) | 0x04))), [], "Layer II");
  assert.deepEqual(split(variant((p) => (p[3] = (p[3] & ~3) | 2))), [], "reserved emphasis");

  const xing = mp3Frame(rand, { version: 1, kbps: 128, sampleRate: 44100 });
  xing.bytes.fill(0, 4);
  xing.bytes.set(Buffer.from("Xing"), 36); // where the Xing/Info header sits in an MPEG-1 stereo frame
  const music = mp3Stream(rand, 3, 1, 44100, false);
  assertFrames(
    split(joined([xing, ...music])),
    [xing, ...music],
    "a Xing frame is returned as a frame"
  );

  const one = mp3Frame(rand, { version: 2, kbps: 64, sampleRate: 22050, mono: true });
  assertFrames(split(one.bytes), [one], "a single frame at the start");
  const frames = mp3Stream(rand, 5, 1, 32000, false);
  const cut = joined(frames).subarray(0, joined(frames).length - 10);
  assertFrames(split(cut), frames.slice(0, 4), "a truncated last frame is dropped");
  const lone = Buffer.concat([Buffer.from([1, 2, 3, 0xff, 0x00]), frames[0].bytes]);
  assertFrames(split(lone), [frames[0]], "after garbage, a frame that ends the data exactly");
  const splitter = Containers.createMp3FrameSplitter();
  assert.deepEqual(splitter.push(new Uint8Array(0)), []);
  assert.deepEqual(splitter.flush(), []);
  assert.throws(() => splitter.push("text"), TypeError);
});

const lamePath = path.join(__dirname, "..", "node_modules", "@breezystack", "lamejs");
test(
  "MP3 splitter tiles lamejs output exactly (1 s of sine)",
  { skip: !fs.existsSync(lamePath) && "@breezystack/lamejs is not installed" },
  async () => {
    const { Mp3Encoder } = await import("@breezystack/lamejs");
    for (const [channels, sampleRate, kbps, samples] of [
      [2, 44100, 128, 1152],
      [2, 48000, 192, 1152],
      [1, 44100, 64, 1152],
      [2, 24000, 64, 576]
    ]) {
      const encoder = new Mp3Encoder(channels, sampleRate, kbps);
      const left = new Int16Array(sampleRate);
      const right = new Int16Array(sampleRate);
      for (let i = 0; i < sampleRate; i++) {
        left[i] = Math.round(12000 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
        right[i] = Math.round(9000 * Math.sin((2 * Math.PI * 660 * i) / sampleRate));
      }
      const parts = [];
      for (let o = 0; o < sampleRate; o += 4410) {
        const l = left.subarray(o, o + 4410);
        const encoded =
          channels === 2
            ? encoder.encodeBuffer(l, right.subarray(o, o + 4410))
            : encoder.encodeBuffer(l);
        if (encoded.length) parts.push(Buffer.from(encoded));
      }
      const flushed = encoder.flush();
      if (flushed.length) parts.push(Buffer.from(flushed));
      const mp3 = Buffer.concat(parts);
      const frames = split(mp3, makeRandom(sampleRate));
      const label = `${channels} ch ${sampleRate} Hz ${kbps} kbps`;
      assert.ok(joined(frames).equals(mp3), `${label}: the frames are the whole output, in order`);
      assert.ok(frames.length * samples >= sampleRate, `${label}: the frames cover the second`);
      for (const f of frames) {
        assert.equal(f.sampleRate, sampleRate);
        assert.equal(f.samples, samples);
        assert.equal(f.channels, channels);
        assert.equal(f.bitrateKbps, kbps);
      }
    }
  }
);

test("the Xing / Info / VBRI frame at the head of an MP3 is told from audio", () => {
  const rand = makeRandom(7);
  const audio = mp3Frame(rand, { version: 1, kbps: 128, sampleRate: 44100 }).bytes;
  audio.fill(0x55, 4);
  assert.equal(Containers.isMp3InfoFrame(audio), false);
  for (const [tag, at] of [["Xing", 36], ["Info", 21], ["VBRI", 36], ["Info", 13]]) {
    const f = new Uint8Array(audio);
    f.set(Buffer.from(tag, "latin1"), at);
    assert.equal(Containers.isMp3InfoFrame(f), true, `${tag} at ${at}`);
  }
  const late = new Uint8Array(audio);
  late.set(Buffer.from("Xing", "latin1"), 200);
  assert.equal(Containers.isMp3InfoFrame(late), false, "only where the tag belongs");
  assert.equal(Containers.isMp3InfoFrame(new Uint8Array(3)), false);
});
