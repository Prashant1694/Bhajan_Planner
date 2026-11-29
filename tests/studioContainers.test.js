// The WebCodecs export's file containers (public/js/live-stream-containers.js). SHA-256 is checked against
// node:crypto; Ogg Opus pages and M4A boxes are read back with small parsers written here, independently of
// the module; the MP3 frame splitter runs on synthetic streams (ID3 tags, garbage, odd push sizes) and on
// real lamejs output.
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

// ---------------------------------------------------------------- Ogg Opus

// Ogg's CRC bit by bit, written independently of the module's table.
function oggCrcBitwise(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let k = 0; k < 8; k++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}

function parseOgg(file) {
  const buf = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  const pages = [];
  let o = 0;
  while (o < buf.length) {
    assert.equal(buf.toString("latin1", o, o + 4), "OggS", `capture pattern at byte ${o}`);
    assert.equal(buf[o + 4], 0, "stream structure version");
    const flags = buf[o + 5];
    assert.equal(flags & ~7, 0, "only the continued/BOS/EOS flags");
    const nSegs = buf[o + 26];
    const lacing = Array.from(buf.subarray(o + 27, o + 27 + nSegs));
    const size = 27 + nSegs + lacing.reduce((a, b) => a + b, 0);
    assert.ok(o + size <= buf.length, "page fits in the file");
    const zeroed = Buffer.from(buf.subarray(o, o + size));
    zeroed.fill(0, 22, 26);
    const page = {
      flags,
      granule: buf.readBigInt64LE(o + 6),
      serial: buf.readUInt32LE(o + 14),
      sequence: buf.readUInt32LE(o + 18),
      lacing,
      data: buf.subarray(o + 27 + nSegs, o + size)
    };
    assert.equal(oggCrcBitwise(zeroed), buf.readUInt32LE(o + 22), `CRC of page ${page.sequence}`);
    pages.push(page);
    o += size;
  }
  return pages;
}

// Packets put back together across pages, each with its lacing values and the page it ends on.
function oggPackets(pages) {
  const packets = [];
  let parts = [];
  let lacing = [];
  pages.forEach((page, index) => {
    assert.equal(page.flags & 1, parts.length > 0 ? 1 : 0, `continued flag of page ${index}`);
    let o = 0;
    for (const v of page.lacing) {
      parts.push(page.data.subarray(o, o + v));
      lacing.push(v);
      o += v;
      if (v < 255) {
        packets.push({ bytes: Buffer.concat(parts), lacing, page: index });
        parts = [];
        lacing = [];
      }
    }
  });
  assert.equal(parts.length, 0, "the stream does not end inside a packet");
  return packets;
}

// What each audio page's granule must be under RFC 7845: the samples of every packet that ends on or
// before it (the pre-skip samples are among them); -1 where no packet ends; the last page's is trimmed.
function expectedGranules(pages, audioPackets, samplesOf, lastGranule) {
  const endedOn = new Map();
  let samples = 0;
  audioPackets.forEach((p, i) => {
    samples += samplesOf(i);
    endedOn.set(p.page, samples);
  });
  return pages.map((_, i) => {
    if (i < 2) return 0n;
    if (i === pages.length - 1) return BigInt(lastGranule);
    return endedOn.has(i) ? BigInt(endedOn.get(i)) : -1n;
  });
}

test("Ogg Opus headers: OpusHead alone on page 0, OpusTags with UTF-8 comments on page 1", () => {
  const title = "Śrī Rāma Bhajan";
  const w = Containers.createOggOpusWriter({
    channels: 2,
    preSkip: 312,
    inputSampleRate: 48000,
    outputGain: -256,
    serial: 0x12345678,
    vendor: "Bhajan Planner",
    tags: { TITLE: title, DATE: "2026-11-28", ARTIST: ["Group A", "Group B"], COMMENT: null }
  });
  const pages = parseOgg(w.header());
  assert.equal(pages.length, 2);
  const [p0, p1] = pages;
  assert.equal(p0.flags, 2, "beginning of stream, nothing else");
  assert.equal(p0.granule, 0n);
  assert.equal(p0.sequence, 0);
  assert.equal(p0.serial, 0x12345678);
  assert.deepEqual(p0.lacing, [19], "one 19-byte packet");
  const head = p0.data;
  assert.equal(head.toString("latin1", 0, 8), "OpusHead");
  assert.equal(head[8], 1, "version");
  assert.equal(head[9], 2, "channels");
  assert.equal(head.readUInt16LE(10), 312, "pre-skip");
  assert.equal(head.readUInt32LE(12), 48000, "input sample rate");
  assert.equal(head.readInt16LE(16), -256, "output gain, Q7.8");
  assert.equal(head[18], 0, "mapping family");
  assert.deepEqual(Containers.parseOpusHead(head), {
    version: 1,
    channels: 2,
    preSkip: 312,
    inputSampleRate: 48000,
    outputGain: -256,
    mappingFamily: 0
  });

  assert.equal(p1.flags, 0);
  assert.equal(p1.granule, 0n);
  assert.equal(p1.sequence, 1);
  assert.equal(p1.serial, 0x12345678);
  const tags = p1.data;
  assert.equal(tags.toString("latin1", 0, 8), "OpusTags");
  let o = 8;
  const vendorLength = tags.readUInt32LE(o);
  assert.equal(tags.toString("utf8", o + 4, o + 4 + vendorLength), "Bhajan Planner");
  o += 4 + vendorLength;
  const count = tags.readUInt32LE(o);
  o += 4;
  const comments = [];
  for (let i = 0; i < count; i++) {
    const length = tags.readUInt32LE(o);
    comments.push(tags.subarray(o + 4, o + 4 + length));
    o += 4 + length;
  }
  assert.equal(o, tags.length, "nothing after the comment list");
  assert.deepEqual(
    comments.map((c) => c.toString("utf8")),
    ["TITLE=" + title, "DATE=2026-11-28", "ARTIST=Group A", "ARTIST=Group B"]
  );
  assert.ok(comments[0].equals(Buffer.from("TITLE=" + title, "utf8")));
  assert.ok(comments[0].length > ("TITLE=" + title).length, "the title is stored as UTF-8 bytes");
});

test("Ogg Opus: an OpusTags packet too big for one page continues on the next, then audio starts", () => {
  const lyrics = "ॐ ".repeat(28000); // 4 UTF-8 bytes each: 112 KB, more than a page holds (65025)
  const w = Containers.createOggOpusWriter({ serial: 5, tags: { LYRICS: lyrics } });
  const file = Buffer.concat([w.header(), w.packet(new Uint8Array(100), 960), w.finish(500)]);
  const pages = parseOgg(file);
  assert.deepEqual(
    pages.map((p) => [p.flags, p.granule]),
    [
      [2, 0n], // OpusHead
      [0, -1n], // the first part of OpusTags: no packet ends here
      [1, 0n], // the rest, continued; the page where OpusTags completes has granule 0
      [4, 812n]
    ]
  );
  const packets = oggPackets(pages);
  assert.equal(packets[1].page, 2);
  assert.equal(packets[1].bytes.toString("latin1", 0, 8), "OpusTags");
  assert.ok(packets[1].bytes.includes(Buffer.from("LYRICS=" + lyrics, "utf8")));
  assert.equal(packets[2].page, 3, "audio begins on a page of its own");
});

test("Ogg Opus copies WebCodecs' OpusHead byte for byte and uses its pre-skip", () => {
  const webCodecsHead = Buffer.from("4f707573486561640102380180bb0000000000", "hex");
  assert.deepEqual(Containers.parseOpusHead(webCodecsHead), {
    version: 1,
    channels: 2,
    preSkip: 312,
    inputSampleRate: 48000,
    outputGain: 0,
    mappingFamily: 0
  });
  // As an ArrayBuffer (a WebCodecs description may be one); the head overrides channels and preSkip
  const w = Containers.createOggOpusWriter({
    opusHead: Uint8Array.from(webCodecsHead).buffer,
    channels: 1,
    preSkip: 0,
    serial: 7
  });
  const file = Buffer.concat([w.header(), w.packet(new Uint8Array(40), 960), w.finish(500)]);
  const pages = parseOgg(file);
  assert.ok(pages[0].data.equals(webCodecsHead));
  assert.equal(pages.length, 3);
  assert.equal(pages[2].flags, 4, "end of stream");
  assert.equal(pages[2].granule, 812n, "pre-skip 312 + 500 input samples");
});

test("Ogg Opus pages: sequence, serial, CRC, flags and granules over a stream of 20 ms packets", () => {
  const rand = makeRandom(3);
  const serial = 0xdeadbeef;
  const w = Containers.createOggOpusWriter({ preSkip: 312, serial, tags: { TITLE: "Bhajan" } });
  const parts = [w.header()];
  const input = [];
  for (let i = 0; i < 520; i++) {
    const p = randomBytes(rand, randomInt(rand, 3, 400));
    input.push(p);
    const out = w.packet(p, 960);
    assert.ok(out instanceof Uint8Array);
    parts.push(out);
  }
  // The encoder's padding ends 517 samples into the last packet
  const total = 520 * 960 - 312 - 517;
  parts.push(w.finish(total));
  const pages = parseOgg(Buffer.concat(parts));

  assert.equal(
    pages.length,
    2 + 11,
    "a second (50 packets) per page: 10 full pages and a last one"
  );
  pages.forEach((p, i) => {
    assert.equal(p.sequence, i, "consecutive sequence numbers");
    assert.equal(p.serial, serial);
    assert.equal(p.flags & 2, i === 0 ? 2 : 0, "beginning of stream on page 0 only");
    assert.equal(
      p.flags & 4,
      i === pages.length - 1 ? 4 : 0,
      "end of stream on the last page only"
    );
  });
  const packets = oggPackets(pages);
  assert.equal(packets.length, 2 + input.length);
  const audio = packets.slice(2);
  audio.forEach((p, i) => assert.ok(same(input[i], p.bytes), `packet ${i}`));
  for (let i = 2; i < pages.length; i++) {
    const onPage = audio.filter((p) => p.page === i).length;
    assert.equal(onPage, i < pages.length - 1 ? 50 : 20, `packets ending on page ${i}`);
  }

  const want = expectedGranules(pages, audio, () => 960, 312 + total);
  assert.deepEqual(
    pages.map((p) => p.granule),
    want
  );
  for (let i = 3; i < pages.length; i++) {
    assert.ok(pages[i].granule >= pages[i - 1].granule, "monotonic");
  }
  assert.equal(pages.at(-1).granule, BigInt(312 + total), "decoded length = pre-skip + input");
});

test("Ogg Opus lacing: packets of 255, 510, 65025 and 70000 bytes span segments and pages exactly", () => {
  const rand = makeRandom(4);
  const sizes = [100, 255, 3, 510, 254, 256, 70000, 12, 65025, 1, 65024, 300, 765, 200];
  const input = sizes.map((n) => randomBytes(rand, n));
  const samplesOf = (i) => (i % 3 === 0 ? 960 : 480);
  const w = Containers.createOggOpusWriter({ serial: 99, preSkip: 312 });
  const parts = [w.header()];
  input.forEach((p, i) => parts.push(w.packet(p, samplesOf(i))));
  parts.push(w.finish());
  const pages = parseOgg(Buffer.concat(parts));

  pages.forEach((p, i) => {
    assert.equal(p.sequence, i);
    assert.ok(p.lacing.length <= 255, "at most 255 segments a page");
  });
  const audio = oggPackets(pages).slice(2);
  assert.equal(audio.length, input.length);
  audio.forEach((p, i) => {
    assert.ok(same(input[i], p.bytes), `packet ${i} (${sizes[i]} bytes)`);
    const n = sizes[i];
    const lacing = Array(Math.floor(n / 255))
      .fill(255)
      .concat([n % 255]);
    assert.deepEqual(p.lacing, lacing, `lacing of the ${n}-byte packet`);
  });
  const total = input.reduce((a, _, i) => a + samplesOf(i), 0);
  // finish() without a total keeps every decoded sample
  assert.deepEqual(
    pages.map((p) => p.granule),
    expectedGranules(pages, audio, samplesOf, total)
  );
  const partOnly = pages.filter((p, i) => i >= 2 && p.granule === -1n);
  assert.ok(partOnly.length >= 2, "pages that carry only part of a packet have granule -1");
  assert.ok(
    pages.some((p) => p.flags & 1),
    "and the pages after them are flagged continued"
  );
});

test("Ogg Opus end trimming stays within the last page; misuse throws", () => {
  const start = () => {
    // maxPageDurationMs 20: one 20 ms packet per page
    const w = Containers.createOggOpusWriter({ serial: 1, preSkip: 312, maxPageDurationMs: 20 });
    const parts = [w.header()];
    for (let i = 0; i < 5; i++) parts.push(w.packet(new Uint8Array(50), 960));
    return { w, parts };
  };
  let run = start();
  run.parts.push(run.w.finish(10 ** 6));
  let pages = parseOgg(Buffer.concat(run.parts));
  assert.equal(pages.length, 2 + 5);
  assert.equal(pages.at(-1).granule, 4800n, "no more than the packets hold");
  run = start();
  run.parts.push(run.w.finish(0));
  pages = parseOgg(Buffer.concat(run.parts));
  assert.equal(pages.at(-1).granule, 3840n, "no less than the previous page already promised");

  const w = Containers.createOggOpusWriter({ serial: 1 });
  assert.throws(() => w.packet(new Uint8Array(10), 960), /header\(\) comes first/);
  w.header();
  assert.throws(() => w.header(), /already written/);
  assert.throws(() => w.packet(new Uint8Array(10), 9.5), RangeError);
  assert.throws(() => w.packet("not bytes", 960), TypeError);
  w.finish(0);
  assert.throws(() => w.packet(new Uint8Array(10), 960), /already finished/);
  assert.throws(() => Containers.createOggOpusWriter({ channels: 3 }), RangeError);
  assert.throws(() => Containers.createOggOpusWriter({ tags: { "A=B": "x" } }), TypeError);
  assert.throws(() =>
    Containers.parseOpusHead(Buffer.from("OpusTags\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"))
  );
  assert.throws(() => Containers.parseOpusHead(new Uint8Array(10)), /not an OpusHead/);
  const v2 = Buffer.from("4f707573486561641002380180bb0000000000", "hex"); // major version 1: incompatible
  assert.throws(() => Containers.parseOpusHead(v2), /version/);
});

test("crc32Ogg is Ogg's CRC-32 (polynomial 0x04C11DB7, MSB first, initial 0, no final xor)", () => {
  // CRC-32/CKSUM's check value 0x765e7680 without its final inversion
  assert.equal(Containers.crc32Ogg(Buffer.from("123456789")), 0x89a1897f);
  assert.equal(Containers.crc32Ogg(new Uint8Array(0)), 0);
  const rand = makeRandom(6);
  for (const n of [1, 2, 27, 1000, 4096]) {
    const data = randomBytes(rand, n);
    assert.equal(Containers.crc32Ogg(data), oggCrcBitwise(data));
    assert.equal(Containers.crc32Ogg(data.buffer), oggCrcBitwise(data));
  }
});

// ---------------------------------------------------------------- M4A

const CONTAINER_BOXES = new Set([
  "moov",
  "trak",
  "edts",
  "mdia",
  "minf",
  "dinf",
  "stbl",
  "udta",
  "ilst"
]);
const FIELDS_BEFORE_CHILDREN = { meta: 4, dref: 8, stsd: 8, mp4a: 28, "©nam": 0, "©day": 0 };

// The box tree of buf[start, end): every size must fit its parent and the children must fill it exactly.
function parseBoxes(buf, start, end) {
  const boxes = [];
  let o = start;
  while (o < end) {
    assert.ok(end - o >= 8, `room for a box header at ${o}`);
    let size = buf.readUInt32BE(o);
    const type = buf.toString("latin1", o + 4, o + 8);
    let header = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(o + 8));
      header = 16;
    }
    assert.ok(
      size >= header && o + size <= end,
      `'${type}' at ${o} (size ${size}) fits its parent`
    );
    const box = { type, start: o, size, payload: o + header, end: o + size };
    if (CONTAINER_BOXES.has(type)) box.children = parseBoxes(buf, box.payload, box.end);
    else if (type in FIELDS_BEFORE_CHILDREN) {
      box.children = parseBoxes(buf, box.payload + FIELDS_BEFORE_CHILDREN[type], box.end);
    }
    boxes.push(box);
    o += size;
  }
  assert.equal(o, end, "the boxes fill their parent exactly");
  return boxes;
}

function find(boxes, pathString) {
  let level = boxes;
  let box = null;
  for (const type of pathString.split("/")) {
    box = (level || []).find((b) => b.type === type);
    assert.ok(box, `box ${pathString} (missing '${type}')`);
    level = box.children;
  }
  return box;
}

const childTypes = (box) => box.children.map((b) => b.type);
const u64 = (buf, o) => Number(buf.readBigUInt64BE(o));

function readDescriptor(buf, o) {
  const tag = buf[o];
  let size = 0;
  let i = o + 1;
  let b;
  do {
    b = buf[i++];
    size = size * 128 + (b & 0x7f);
  } while (b & 0x80);
  return { tag, payload: i, end: i + size };
}

// Everything a player needs from moov, read field by field.
function readMoov(buf, moov) {
  const out = {};
  const mvhd = find(moov, "moov/mvhd");
  const v = buf[mvhd.payload];
  out.mvhd = {
    version: v,
    timescale: buf.readUInt32BE(mvhd.payload + (v ? 20 : 12)),
    duration: v ? u64(buf, mvhd.payload + 24) : buf.readUInt32BE(mvhd.payload + 16)
  };
  const tkhd = find(moov, "moov/trak/tkhd");
  const tv = buf[tkhd.payload];
  out.tkhd = {
    version: tv,
    flags: buf.readUIntBE(tkhd.payload + 1, 3),
    trackId: buf.readUInt32BE(tkhd.payload + (tv ? 20 : 12)),
    duration: tv ? u64(buf, tkhd.payload + 28) : buf.readUInt32BE(tkhd.payload + 20),
    volume: buf.readUInt16BE(tkhd.payload + (tv ? 48 : 36))
  };
  const elst = find(moov, "moov/trak/edts/elst");
  const ev = buf[elst.payload];
  out.elst = {
    version: ev,
    entries: buf.readUInt32BE(elst.payload + 4),
    segmentDuration: ev ? u64(buf, elst.payload + 8) : buf.readUInt32BE(elst.payload + 8),
    mediaTime: ev
      ? Number(buf.readBigInt64BE(elst.payload + 16))
      : buf.readInt32BE(elst.payload + 12),
    rate: buf.readInt16BE(elst.payload + (ev ? 24 : 16)),
    end: elst.end - elst.payload
  };
  const mdhd = find(moov, "moov/trak/mdia/mdhd");
  const mv = buf[mdhd.payload];
  out.mdhd = {
    version: mv,
    timescale: buf.readUInt32BE(mdhd.payload + (mv ? 20 : 12)),
    duration: mv ? u64(buf, mdhd.payload + 24) : buf.readUInt32BE(mdhd.payload + 16),
    language: buf.readUInt16BE(mdhd.payload + (mv ? 32 : 20))
  };
  const hdlr = find(moov, "moov/trak/mdia/hdlr");
  out.handler = buf.toString("latin1", hdlr.payload + 8, hdlr.payload + 12);
  const url = find(moov, "moov/trak/mdia/minf/dinf/dref/url ");
  out.urlFlags = buf.readUIntBE(url.payload + 1, 3);
  const mp4a = find(moov, "moov/trak/mdia/minf/stbl/stsd/mp4a");
  out.mp4a = {
    dataReference: buf.readUInt16BE(mp4a.payload + 6),
    channels: buf.readUInt16BE(mp4a.payload + 16),
    sampleSize: buf.readUInt16BE(mp4a.payload + 18),
    sampleRate: buf.readUInt32BE(mp4a.payload + 24) / 65536
  };
  const esds = find(moov, "moov/trak/mdia/minf/stbl/stsd/mp4a/esds");
  const es = readDescriptor(buf, esds.payload + 4);
  assert.equal(es.tag, 3, "ES_Descriptor");
  assert.equal(es.end, esds.end, "the ES_Descriptor fills esds");
  assert.equal(buf[es.payload + 2], 0, "no ES flags");
  const dc = readDescriptor(buf, es.payload + 3);
  assert.equal(dc.tag, 4, "DecoderConfigDescriptor");
  const dsi = readDescriptor(buf, dc.payload + 13);
  assert.equal(dsi.tag, 5, "DecoderSpecificInfo");
  assert.equal(dsi.end, dc.end);
  const sl = readDescriptor(buf, dc.end);
  assert.equal(sl.tag, 6, "SLConfigDescriptor");
  assert.equal(sl.end, es.end);
  out.esds = {
    objectType: buf[dc.payload],
    streamTypeByte: buf[dc.payload + 1],
    bufferSize: buf.readUIntBE(dc.payload + 2, 3),
    maxBitrate: buf.readUInt32BE(dc.payload + 5),
    avgBitrate: buf.readUInt32BE(dc.payload + 9),
    asc: Buffer.from(buf.subarray(dsi.payload, dsi.end)),
    sl: Array.from(buf.subarray(sl.payload, sl.end))
  };

  const stbl = find(moov, "moov/trak/mdia/minf/stbl");
  const stts = find(stbl.children, "stts");
  out.stts = [];
  for (let i = 0, n = buf.readUInt32BE(stts.payload + 4); i < n; i++) {
    out.stts.push([
      buf.readUInt32BE(stts.payload + 8 + 8 * i),
      buf.readUInt32BE(stts.payload + 12 + 8 * i)
    ]);
  }
  assert.equal(stts.end, stts.payload + 8 + 8 * out.stts.length);
  const stsc = find(stbl.children, "stsc");
  out.stsc = [];
  for (let i = 0, n = buf.readUInt32BE(stsc.payload + 4); i < n; i++) {
    const at = stsc.payload + 8 + 12 * i;
    out.stsc.push([buf.readUInt32BE(at), buf.readUInt32BE(at + 4), buf.readUInt32BE(at + 8)]);
  }
  assert.equal(stsc.end, stsc.payload + 8 + 12 * out.stsc.length);
  const stsz = find(stbl.children, "stsz");
  const fixed = buf.readUInt32BE(stsz.payload + 4);
  const count = buf.readUInt32BE(stsz.payload + 8);
  out.stszFixed = fixed;
  out.sizes = [];
  for (let i = 0; i < count; i++) {
    out.sizes.push(fixed || buf.readUInt32BE(stsz.payload + 12 + 4 * i));
  }
  assert.equal(stsz.end, stsz.payload + 12 + (fixed ? 0 : 4 * count));
  const offsets = stbl.children.find((b) => b.type === "stco" || b.type === "co64");
  out.offsetBox = offsets.type;
  out.chunkOffsets = [];
  const wide = offsets.type === "co64" ? 8 : 4;
  for (let i = 0, n = buf.readUInt32BE(offsets.payload + 4); i < n; i++) {
    const at = offsets.payload + 8 + wide * i;
    out.chunkOffsets.push(wide === 8 ? u64(buf, at) : buf.readUInt32BE(at));
  }
  assert.equal(offsets.end, offsets.payload + 8 + wide * out.chunkOffsets.length);
  return out;
}

// Where each frame lies according to stsc + chunk offsets + stsz.
function frameLocations(info) {
  const locations = [];
  let frame = 0;
  info.chunkOffsets.forEach((chunkOffset, c) => {
    let perChunk = 0;
    for (const [first, n] of info.stsc) if (first <= c + 1) perChunk = n;
    let o = chunkOffset;
    for (let k = 0; k < perChunk; k++, frame++) {
      locations.push({ offset: o, size: info.sizes[frame] });
      o += info.sizes[frame];
    }
  });
  assert.equal(frame, info.sizes.length, "the chunks hold every frame");
  return locations;
}

function writeM4a(options, frames, total) {
  const m = Containers.createM4aWriter(options);
  const head = m.header();
  const parts = [head];
  for (const f of frames) {
    const out = m.frame(f.bytes, f.duration);
    assert.ok(same(f.bytes, out), "frame() hands back the frame's bytes");
    parts.push(out);
  }
  const result = m.finish(total);
  parts.push(result.tail);
  const file = Buffer.concat(parts);
  assert.equal(result.mdatPatch.offset, m.mdatSizeOffset);
  assert.equal(result.mdatPatch.bytes.length, 8);
  return { file, head, ...result, mdatSizeOffset: m.mdatSizeOffset };
}

function aacFrames(rand, count, lo, hi) {
  return Array.from({ length: count }, () => ({
    bytes: randomBytes(rand, randomInt(rand, lo, hi))
  }));
}

test("M4A: box tree, sample tables pointing at the frames, gapless edit, esds and the mdat patch", () => {
  const rand = makeRandom(11);
  const frames = aacFrames(rand, 400, 200, 700);
  const asc = Buffer.from("1190", "hex");
  const total = 400 * 1024 - 1024 - 300;
  const { file, head, mdatPatch } = writeM4a(
    {
      sampleRate: 48000,
      channels: 2,
      audioSpecificConfig: asc,
      bitrate: 192000,
      encoderDelay: 1024
    },
    frames,
    total
  );
  assert.equal(head.length, 44);
  assert.equal(mdatPatch.offset, 36);
  file.set(mdatPatch.bytes, mdatPatch.offset);

  const boxes = parseBoxes(file, 0, file.length);
  assert.deepEqual(
    boxes.map((b) => b.type),
    ["ftyp", "mdat", "moov"]
  );
  const ftyp = boxes[0];
  assert.equal(file.toString("latin1", ftyp.payload, ftyp.payload + 4), "M4A ");
  assert.equal(file.readUInt32BE(ftyp.payload + 4), 0, "minor version");
  assert.equal(file.toString("latin1", ftyp.payload + 8, ftyp.end), "M4A isommp42");
  const mdat = boxes[1];
  const dataBytes = frames.reduce((a, f) => a + f.bytes.length, 0);
  assert.equal(file.readUInt32BE(mdat.start), 1, "mdat uses the 64-bit largesize");
  assert.equal(mdat.size, 16 + dataBytes, "the patched largesize is the real mdat size");
  assert.equal(mdat.payload, 44);

  const moov = [boxes[2]];
  assert.deepEqual(childTypes(boxes[2]), ["mvhd", "trak"]);
  assert.deepEqual(childTypes(find(moov, "moov/trak")), ["tkhd", "edts", "mdia"]);
  assert.deepEqual(childTypes(find(moov, "moov/trak/edts")), ["elst"]);
  assert.deepEqual(childTypes(find(moov, "moov/trak/mdia")), ["mdhd", "hdlr", "minf"]);
  assert.deepEqual(childTypes(find(moov, "moov/trak/mdia/minf")), ["smhd", "dinf", "stbl"]);
  assert.deepEqual(childTypes(find(moov, "moov/trak/mdia/minf/dinf/dref")), ["url "]);
  const stbl = find(moov, "moov/trak/mdia/minf/stbl");
  assert.deepEqual(childTypes(stbl), ["stsd", "stts", "stsc", "stsz", "stco"]);
  assert.deepEqual(childTypes(find(moov, "moov/trak/mdia/minf/stbl/stsd")), ["mp4a"]);
  assert.deepEqual(childTypes(find(moov, "moov/trak/mdia/minf/stbl/stsd/mp4a")), ["esds"]);

  const info = readMoov(file, moov);
  assert.deepEqual(info.mvhd, { version: 0, timescale: 48000, duration: total });
  assert.deepEqual(info.tkhd, {
    version: 0,
    flags: 7,
    trackId: 1,
    duration: total,
    volume: 0x0100
  });
  assert.deepEqual(info.elst, {
    version: 0,
    entries: 1,
    segmentDuration: total,
    mediaTime: 1024,
    rate: 1,
    end: 20
  });
  assert.deepEqual(info.mdhd, {
    version: 0,
    timescale: 48000,
    duration: 400 * 1024,
    language: 0x55c4
  });
  assert.equal(info.handler, "soun");
  assert.equal(info.urlFlags, 1);
  assert.deepEqual(info.mp4a, { dataReference: 1, channels: 2, sampleSize: 16, sampleRate: 48000 });
  assert.equal(info.esds.objectType, 0x40);
  assert.equal(info.esds.streamTypeByte >> 2, 5, "audio stream");
  assert.ok(info.esds.asc.equals(asc), "the AudioSpecificConfig as given");
  assert.deepEqual(info.esds.sl, [2]);
  const sizes = frames.map((f) => f.bytes.length);
  assert.equal(info.esds.bufferSize, Math.max(...sizes));
  assert.equal(info.esds.avgBitrate, Math.round((dataBytes * 8 * 48000) / (400 * 1024)));
  let peak = 0; // most bytes in any one second, the slow way
  for (let i = 0; i < sizes.length; i++) {
    let sum = 0;
    for (let j = i; j < sizes.length && (j - i) * 1024 < 48000; j++) sum += sizes[j];
    peak = Math.max(peak, sum * 8);
  }
  assert.equal(info.esds.maxBitrate, peak);

  assert.deepEqual(info.stts, [[400, 1024]]);
  assert.equal(info.stszFixed, 0);
  assert.deepEqual(info.sizes, sizes);
  assert.deepEqual(
    info.stsc,
    [
      [1, 47, 1],
      [9, 24, 1]
    ],
    "chunks of 47 frames (just over a second), the last one shorter"
  );
  const locations = frameLocations(info);
  locations.forEach((loc, i) => {
    assert.ok(
      loc.offset >= mdat.payload && loc.offset + loc.size <= mdat.end,
      `frame ${i} inside mdat`
    );
    assert.ok(
      same(frames[i].bytes, file.subarray(loc.offset, loc.offset + loc.size)),
      `frame ${i} bytes`
    );
  });
});

test("M4A: equal frame sizes, mixed durations, 44.1 kHz mono and iTunes-style metadata", () => {
  const rand = makeRandom(12);
  const frames = [];
  for (let i = 0; i < 100; i++) {
    frames.push({ bytes: randomBytes(rand, 371), duration: i === 60 ? 512 : undefined });
  }
  const title = "Śrī Rāma Bhajan";
  const { file, mdatPatch } = writeM4a(
    {
      sampleRate: 44100,
      channels: 1,
      audioSpecificConfig: Buffer.from("1208", "hex"),
      bitrate: 96000,
      title,
      date: "2026-11-28"
    },
    frames
  );
  file.set(mdatPatch.bytes, mdatPatch.offset);
  const boxes = parseBoxes(file, 0, file.length);
  const moov = [boxes[2]];
  assert.deepEqual(childTypes(boxes[2]), ["mvhd", "trak", "udta"]);
  const info = readMoov(file, moov);
  const media = 99 * 1024 + 512;
  assert.equal(info.stszFixed, 371, "one size for all frames, no table");
  assert.equal(info.sizes.length, 100);
  assert.deepEqual(info.stts, [
    [60, 1024],
    [1, 512],
    [39, 1024]
  ]);
  assert.equal(info.mdhd.duration, media);
  assert.equal(
    info.elst.segmentDuration,
    media,
    "no total given: the whole media, from encoderDelay 0"
  );
  assert.equal(info.elst.mediaTime, 0);
  assert.equal(info.mvhd.duration, media);
  assert.deepEqual(info.mp4a, { dataReference: 1, channels: 1, sampleSize: 16, sampleRate: 44100 });
  // 44 frames of 1024 are the first chunk to reach a second at 44.1 kHz; frame 60 is shorter
  assert.equal(info.stsc[0][1], 44);
  frameLocations(info).forEach((loc, i) => {
    assert.ok(
      same(frames[i].bytes, file.subarray(loc.offset, loc.offset + loc.size)),
      `frame ${i}`
    );
  });

  const meta = find(moov, "moov/udta/meta");
  assert.deepEqual(childTypes(meta), ["hdlr", "ilst"]);
  const hdlr = meta.children[0];
  assert.equal(file.toString("latin1", hdlr.payload + 8, hdlr.payload + 12), "mdir");
  const ilst = meta.children[1];
  assert.deepEqual(childTypes(ilst), ["©nam", "©day"]);
  const text = (item) => {
    const data = item.children[0];
    assert.equal(data.type, "data");
    assert.equal(file.readUInt32BE(data.payload), 1, "UTF-8 text");
    return file.toString("utf8", data.payload + 8, data.end);
  };
  assert.equal(text(ilst.children[0]), title);
  assert.equal(text(ilst.children[1]), "2026-11-28");
});

test("M4A: chunk offsets beyond 4 GiB switch to co64, and the 64-bit mdat size is patched", () => {
  const rand = makeRandom(13);
  const frames = aacFrames(rand, 100, 90, 110);
  const asc = Buffer.from("1190", "hex");
  const options = (baseOffset) => ({ sampleRate: 48000, audioSpecificConfig: asc, baseOffset });
  const dataBytes = frames.reduce((a, f) => a + f.bytes.length, 0);

  const tailInfo = (tail) => {
    const buf = Buffer.from(tail);
    return readMoov(buf, parseBoxes(buf, 0, buf.length));
  };

  const base = 4.5e9; // as if 4.5 GB of audio came before these frames
  const { file, tail, mdatPatch } = writeM4a(options(base), frames, 100 * 1024);
  assert.equal(Number(Buffer.from(mdatPatch.bytes).readBigUInt64BE(0)), 16 + base + dataBytes);
  const info = tailInfo(tail);
  assert.equal(info.offsetBox, "co64");
  frameLocations(info).forEach((loc, i) => {
    const at = loc.offset - base;
    assert.ok(
      same(frames[i].bytes, file.subarray(at, at + loc.size)),
      `frame ${i} at ${loc.offset}`
    );
  });

  // The switch happens exactly when an offset no longer fits in 32 bits
  const lastChunkStart = 44 + frames.slice(0, 94).reduce((a, f) => a + f.bytes.length, 0); // chunks of 47
  const fits = tailInfo(writeM4a(options(2 ** 32 - 1 - lastChunkStart), frames, 100 * 1024).tail);
  assert.equal(fits.offsetBox, "stco");
  assert.equal(fits.chunkOffsets.at(-1), 2 ** 32 - 1);
  const over = tailInfo(writeM4a(options(2 ** 32 - lastChunkStart), frames, 100 * 1024).tail);
  assert.equal(over.offsetBox, "co64");
  assert.equal(over.chunkOffsets.at(-1), 2 ** 32);
});

test("M4A: durations past 32 bits use version-1 mvhd, tkhd, mdhd and elst", () => {
  const frames = [0, 1, 2].map(() => ({ bytes: new Uint8Array(300).fill(7), duration: 2 ** 31 }));
  const { file, mdatPatch } = writeM4a(
    { sampleRate: 48000, audioSpecificConfig: Buffer.from("1190", "hex"), encoderDelay: 2112 },
    frames
  );
  file.set(mdatPatch.bytes, mdatPatch.offset);
  const boxes = parseBoxes(file, 0, file.length);
  const info = readMoov(file, [boxes[2]]);
  const media = 3 * 2 ** 31;
  assert.deepEqual(info.mdhd, { version: 1, timescale: 48000, duration: media, language: 0x55c4 });
  assert.deepEqual(info.mvhd, { version: 1, timescale: 48000, duration: media - 2112 });
  assert.equal(info.tkhd.version, 1);
  assert.equal(info.tkhd.duration, media - 2112);
  assert.equal(info.tkhd.volume, 0x0100);
  assert.deepEqual(info.elst, {
    version: 1,
    entries: 1,
    segmentDuration: media - 2112,
    mediaTime: 2112,
    rate: 1,
    end: 28
  });
  assert.deepEqual(info.stts, [[3, 2 ** 31]]);
});

test("M4A: an over-long total is clamped to the media; misuse throws", () => {
  const frames = aacFrames(makeRandom(14), 10, 50, 60);
  const options = {
    sampleRate: 48000,
    audioSpecificConfig: Buffer.from("1190", "hex"),
    encoderDelay: 1024
  };
  const { file, mdatPatch } = writeM4a(options, frames, 10 ** 9);
  file.set(mdatPatch.bytes, mdatPatch.offset);
  const info = readMoov(file, [parseBoxes(file, 0, file.length)[2]]);
  assert.equal(info.elst.segmentDuration, 10 * 1024 - 1024);
  assert.equal(info.elst.mediaTime, 1024);

  const m = Containers.createM4aWriter(options);
  assert.throws(() => m.frame(new Uint8Array(10)), /header\(\) comes first/);
  m.header();
  assert.throws(() => m.header(), /already written/);
  assert.throws(() => m.frame(new Uint8Array(10), 0), RangeError);
  m.finish();
  assert.throws(() => m.finish(), /already finished/);
  assert.throws(() => Containers.createM4aWriter({ sampleRate: 48000 }), /audioSpecificConfig/);
  assert.throws(
    () =>
      Containers.createM4aWriter({
        sampleRate: 96000,
        audioSpecificConfig: Buffer.from("1190", "hex")
      }),
    RangeError
  );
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
