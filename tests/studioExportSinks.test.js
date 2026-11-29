// Phase 8: the export sinks (public/js/live-stream-export-sinks.js). WAV and FLAC bytes, the session-folder
// target with its late header patches, and the WebCodecs sinks (AAC in .m4a, Opus in .ogg, MP3 decoded for
// the quality gate) against fake encoders / decoders that keep the audio, so what the gate measures can be
// compared with the master.
/* global File */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Dsp = require("../public/js/live-stream-dsp");
const WavUtils = require("../public/js/live-stream-wav-utils");
const Containers = require("../public/js/live-stream-containers");
const Gate = require("../public/js/live-stream-quality-gate");
const FS = require("../public/js/live-stream-finish-session");
const Sinks = require("../public/js/live-stream-export-sinks");

const JS = path.join(__dirname, "../public/js");
const SR = 48000;

function music(n, seed = 7, level = 0.3) {
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    const env = 0.5 + 0.5 * Math.sin(i / 7000);
    L[i] = level * env * (Math.sin(i * 0.031) + 0.2 * (x / 4294967296 - 0.5));
    R[i] = level * env * (Math.sin(i * 0.027 + 1) - 0.15 * (x / 4294967296 - 0.5));
  }
  return [L, R];
}

// A session-folder writer like LiveStudioRecorder.openArtifactWriter: write appends, writeAt overwrites
// then continues at the end, close returns the file.
function fakeWriter(name) {
  let bytes = new Uint8Array(0);
  let pos = 0;
  const put = (data, at) => {
    const d = data instanceof Uint8Array ? data : new Uint8Array(data);
    const end = at + d.length;
    if (end > bytes.length) {
      const grown = new Uint8Array(end);
      grown.set(bytes);
      bytes = grown;
    }
    bytes.set(d, at);
    return end;
  };
  const w = {
    patches: 0,
    writes: 0,
    async write(data) {
      w.writes += 1;
      pos = put(data, pos);
    },
    async writeAt(position, data, endPosition) {
      w.patches += 1;
      put(data, position);
      pos = endPosition;
    },
    async close() {
      return new File([bytes], name);
    },
    async abort() {
      w.aborted = true;
    }
  };
  return w;
}

const env0 = { LiveStreamDsp: Dsp, LiveStreamWavUtils: WavUtils, LiveStreamContainers: Containers, LiveStreamQualityGate: Gate, File, yieldFn: async () => { } };

async function feed(sink, L, R, step = 4096 * 3 + 17) {
  for (let off = 0; off < L.length; off += step) await sink.write(L.subarray(off, Math.min(L.length, off + step)), R.subarray(off, Math.min(L.length, off + step)));
}

test("every global the sinks look up is a browser feature or one a studio module defines", () => {
  const src = fs.readFileSync(path.join(JS, "live-stream-export-sinks.js"), "utf8");
  const names = [...src.matchAll(/pick\("([A-Za-z]+)"\)/g)].map((m) => m[1]);
  const builtIn = new Set(["AudioEncoder", "AudioDecoder", "AudioData", "EncodedAudioChunk", "Worker", "File"]);
  const defined = new Set();
  for (const f of fs.readdirSync(JS).filter((x) => x.endsWith(".js"))) {
    for (const m of fs.readFileSync(path.join(JS, f), "utf8").matchAll(/(?:root|rootScope)\.(Live[A-Za-z]+)\s*=/g)) defined.add(m[1]);
  }
  assert.ok(names.length >= 6);
  names.filter((n) => !builtIn.has(n)).forEach((n) => assert.ok(defined.has(n), `${n} is not defined by any studio script`));
});

test("24-bit samples are the WAV writer's, and both targets patch headers the same way", async () => {
  const x = new Float32Array([0, 1, -1, 1.5, -1.5, 0.5, -0.5, 1 / 8388608, -1 / 8388608, 0.123456789, -0.987654321]);
  const ints = Sinks.floatToInt24(x);
  const bytes = WavUtils.floatToPcmBytes(x, 24);
  for (let i = 0; i < x.length; i++) {
    const v = bytes[3 * i] | (bytes[3 * i + 1] << 8) | (bytes[3 * i + 2] << 16);
    assert.equal(ints[i], v & 0x800000 ? v - 0x1000000 : v, `sample ${i}`);
  }
  const mem = Sinks.openTarget(null, "a.bin", "x", File);
  const w = fakeWriter("a.bin");
  const disk = Sinks.openTarget(w, "a.bin", "x", File);
  for (const t of [mem, disk]) {
    await t.append(new Uint8Array([1, 2, 3, 4]));
    await t.append(new Uint8Array([5, 6, 7]));
    await t.patch(2, new Uint8Array([9, 9, 9])); // across the two pieces
    await t.append(new Uint8Array([8]));
  }
  const a = new Uint8Array(await (await mem.close()).file.arrayBuffer());
  const b = new Uint8Array(await (await disk.close()).file.arrayBuffer());
  assert.deepEqual(Array.from(a), [1, 2, 9, 9, 9, 6, 7, 8]);
  assert.deepEqual(Array.from(b), Array.from(a));
  assert.equal(w.patches, 1);
});

test("WAV sink: the same bytes as the one-shot WAV encoder, in memory and in the session folder", async () => {
  const [L, R] = music(SR * 3 + 123);
  const want = new Uint8Array(WavUtils.encodeStereoWavBuffer({ left: L, right: R, sampleRate: SR, bitDepth: 24 }));
  for (const writer of [null, fakeWriter("final-master.wav")]) {
    const sink = await Sinks.openSink({ format: FS.formatById("wav_24"), sampleRate: SR, frames: L.length, writer }, env0);
    await feed(sink, L, R);
    const res = await sink.close();
    assert.equal(res.onDisk, Boolean(writer));
    assert.deepEqual(new Uint8Array(await res.file.arrayBuffer()), want);
    assert.equal(res.lossless.verified, true);
  }
});

// ---- fake WebCodecs: packets carry the samples themselves (float32), so decoding gives them back exactly.
function fakeWebCodecs({ frameSize, delay, description }) {
  class EncodedAudioChunk {
    constructor(init) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      this.duration = init.duration;
      this.data = new Uint8Array(init.data);
      this.byteLength = this.data.length;
    }
    copyTo(dst) {
      dst.set(this.data);
    }
  }
  class AudioData {
    constructor(init) {
      this.numberOfFrames = init.numberOfFrames;
      this.numberOfChannels = init.numberOfChannels;
      this.sampleRate = init.sampleRate;
      this.format = init.format;
      this.planes = [];
      for (let c = 0; c < init.numberOfChannels; c++) this.planes.push(new Float32Array(init.data.buffer || init.data, (init.data.byteOffset || 0) + c * init.numberOfFrames * 4, init.numberOfFrames).slice());
    }
    copyTo(dst, opts) {
      dst.set(this.planes[opts.planeIndex]);
    }
    close() { }
  }
  class AudioEncoder {
    constructor(init) {
      this.output = init.output;
      this.encodeQueueSize = 0;
      this.pendingL = Array.from(new Float32Array(delay));
      this.pendingR = Array.from(new Float32Array(delay));
      this.sent = 0;
    }
    configure(cfg) {
      this.cfg = cfg;
    }
    emit(final) {
      while (this.pendingL.length >= frameSize || (final && this.pendingL.length > 0)) {
        const l = this.pendingL.splice(0, frameSize);
        const r = this.pendingR.splice(0, frameSize);
        while (l.length < frameSize) { l.push(0); r.push(0); }
        const bytes = new Uint8Array(frameSize * 8);
        bytes.set(new Uint8Array(Float32Array.from(l).buffer), 0);
        bytes.set(new Uint8Array(Float32Array.from(r).buffer), frameSize * 4);
        const meta = this.sent === 0 ? { decoderConfig: { codec: this.cfg.codec, description } } : undefined;
        this.output(new EncodedAudioChunk({ type: "key", timestamp: 0, duration: Math.round((frameSize * 1e6) / this.cfg.sampleRate), data: bytes }), meta);
        this.sent += 1;
      }
    }
    encode(ad) {
      this.pendingL.push(...ad.planes[0]);
      this.pendingR.push(...ad.planes[1]);
      this.emit(false);
    }
    async flush() {
      this.emit(true);
    }
    close() { }
  }
  class AudioDecoder {
    constructor(init) {
      this.output = init.output;
      this.decodeQueueSize = 0;
    }
    configure(cfg) {
      this.cfg = cfg;
    }
    decode(chunk) {
      const n = chunk.byteLength / 8;
      const f = new Float32Array(chunk.data.buffer, chunk.data.byteOffset, chunk.byteLength / 4);
      const data = new Float32Array(2 * n);
      data.set(f);
      this.output(new AudioData({ format: "f32-planar", sampleRate: this.cfg.sampleRate, numberOfFrames: n, numberOfChannels: 2, data }));
    }
    async flush() { }
    close() { }
  }
  AudioEncoder.isConfigSupported = async (cfg) => ({ supported: cfg.codec === "opus" || cfg.codec === "mp4a.40.2" });
  return { AudioEncoder, AudioDecoder, AudioData, EncodedAudioChunk };
}

function oggPackets(bytes) {
  const out = [];
  let pos = 0;
  let pending = [];
  let lastGranule = null;
  while (pos < bytes.length) {
    assert.equal(String.fromCharCode(...bytes.subarray(pos, pos + 4)), "OggS");
    const dv = new DataView(bytes.buffer, bytes.byteOffset + pos);
    const granule = dv.getUint32(6, true) + dv.getUint32(10, true) * 4294967296;
    const segs = bytes[pos + 26];
    const table = bytes.subarray(pos + 27, pos + 27 + segs);
    let at = pos + 27 + segs;
    for (const len of table) {
      pending.push(bytes.subarray(at, at + len));
      at += len;
      if (len < 255) {
        const total = pending.reduce((a, p) => a + p.length, 0);
        const pkt = new Uint8Array(total);
        let o = 0;
        pending.forEach((p) => { pkt.set(p, o); o += p.length; });
        out.push(pkt);
        pending = [];
      }
    }
    lastGranule = granule;
    pos = at;
  }
  return { packets: out, lastGranule };
}

function findBox(bytes, path4) {
  // depth-first search for the box path (e.g. ["moov", "trak", "edts", "elst"])
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const containers = new Set(["moov", "trak", "edts", "mdia", "minf", "stbl", "udta", "dinf"]);
  function walk(start, end, want) {
    let p = start;
    while (p + 8 <= end) {
      let size = dv.getUint32(p);
      const type = String.fromCharCode(...bytes.subarray(p + 4, p + 8));
      let head = 8;
      if (size === 1) { size = dv.getUint32(p + 8) * 4294967296 + dv.getUint32(p + 12); head = 16; }
      if (type === want[0]) {
        if (want.length === 1) return { start: p, size, head };
        if (containers.has(type)) return walk(p + head, p + size, want.slice(1));
      }
      p += size;
    }
    return null;
  }
  return walk(0, bytes.length, path4);
}

test("Opus sink: Ogg packets, exact length after the pre-skip, and the decoded audio measured", async () => {
  const opusHead = new Uint8Array([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, 2, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0]);
  const wc = fakeWebCodecs({ frameSize: 960, delay: 312, description: opusHead });
  const env = Object.assign({}, env0, wc);
  const [L, R] = music(SR * 2 + 777);
  const sink = await Sinks.openSink({ format: FS.formatById("opus_128"), sampleRate: SR, frames: L.length, writer: fakeWriter("final-master.opus"), tags: { TITLE: "Test" } }, env);
  await feed(sink, L, R);
  const res = await sink.close();
  const bytes = new Uint8Array(await res.file.arrayBuffer());
  const { packets, lastGranule } = oggPackets(bytes);
  assert.deepEqual(Array.from(packets[0].subarray(0, 19)), Array.from(opusHead), "OpusHead from the encoder");
  assert.equal(String.fromCharCode(...packets[1].subarray(0, 8)), "OpusTags");
  assert.equal(packets.length - 2, Math.ceil((L.length + 312) / 960));
  assert.equal(lastGranule, 312 + L.length, "the decoder trims to the exact length");
  const want = Dsp.analyzeLoudnessFull(L, R, SR);
  assert.ok(Math.abs(res.decoded.integratedLufs - want.integratedLufs) < 1e-6);
  assert.ok(Math.abs(res.decoded.truePeakDb - want.truePeakDb) < 1e-6);
  assert.equal(res.decoded.durationSec, L.length / SR);
  assert.equal(res.decoded.clippedSamples, 0);
});

test("AAC sink: the encoder delay is measured and skipped by the M4A edit list", async () => {
  const asc = new Uint8Array([0x11, 0x90]);
  const wc = fakeWebCodecs({ frameSize: 1024, delay: 1024, description: asc });
  const env = Object.assign({}, env0, wc);
  assert.equal(await Sinks.measureAacDelay(env, SR, 192), 1024);
  const [L, R] = music(SR * 2 + 333, 9);
  const writer = fakeWriter("final-master.m4a");
  const sink = await Sinks.openSink({ format: FS.formatById("aac_192"), sampleRate: SR, frames: L.length, writer, tags: { TITLE: "Test", DATE: "2026-11-28" } }, env);
  await feed(sink, L, R);
  const res = await sink.close();
  assert.equal(res.details.encoderDelay, 1024);
  assert.equal(writer.patches, 1, "the mdat size was patched at the end");
  assert.ok(writer.writes <= 3, `small AAC frames are gathered into few writes (${writer.writes} for ${res.details.packets} frames)`);
  const bytes = new Uint8Array(await res.file.arrayBuffer());
  const mdat = findBox(bytes, ["mdat"]);
  assert.equal(mdat.start + mdat.size < bytes.length, true, "moov follows mdat");
  const elst = findBox(bytes, ["moov", "trak", "edts", "elst"]);
  const dv = new DataView(bytes.buffer, bytes.byteOffset + elst.start + elst.head);
  const v1 = bytes[elst.start + elst.head] === 1;
  const segDur = v1 ? dv.getUint32(12) : dv.getUint32(8);
  const mediaTime = v1 ? dv.getUint32(20) : dv.getUint32(12);
  assert.equal(mediaTime, 1024);
  assert.equal(segDur, L.length);
  const stsz = findBox(bytes, ["moov", "trak", "mdia", "minf", "stbl", "stsz"]);
  const count = new DataView(bytes.buffer, bytes.byteOffset + stsz.start + stsz.head).getUint32(8);
  assert.equal(count, Math.ceil((L.length + 1024) / 1024));
  const want = Dsp.analyzeLoudnessFull(L, R, SR);
  assert.ok(Math.abs(res.decoded.integratedLufs - want.integratedLufs) < 1e-6, "the decoded audio is the master once the delay is skipped");
  assert.equal(res.decoded.durationSec, L.length / SR);
});

test("MP3 sink: chunks go to the file as they come and the decoded frames are measured", async () => {
  // A fake LAME stream: valid MPEG-1 Layer III headers (320 kbps, 48 kHz, 960-byte frames); the fake decoder
  // turns each frame into 1152 samples at a fixed level.
  const frame = () => {
    const b = new Uint8Array(960);
    b.set([0xff, 0xfb, 0xe4, 0xc4]);
    return b;
  };
  let frames = 0;
  const DawExport = {
    createMp3Stream: (o) => {
      let pushed = 0;
      return {
        async push(L) {
          pushed += L.length;
          while (pushed >= 1152) {
            pushed -= 1152;
            frames += 1;
            o.onChunk(frame());
          }
        },
        async finish() {
          if (pushed > 0) { frames += 1; o.onChunk(frame()); }
          return [];
        },
        abort() { }
      };
    }
  };
  class EncodedAudioChunk { constructor(init) { this.byteLength = init.data.length; } }
  class AudioDecoder {
    constructor(init) { this.output = init.output; this.decodeQueueSize = 0; }
    configure(cfg) { this.cfg = cfg; }
    decode() {
      const data = new Float32Array(2 * 1152).fill(0.25);
      this.output({ numberOfFrames: 1152, numberOfChannels: 2, copyTo: (dst, o) => dst.set(data.subarray(o.planeIndex * 1152, (o.planeIndex + 1) * 1152)), close() { } });
    }
    async flush() { }
    close() { }
  }
  const env = Object.assign({}, env0, { LiveStudioExport: DawExport, AudioDecoder, EncodedAudioChunk });
  const [L, R] = music(SR + 100);
  const writer = fakeWriter("final-master.mp3");
  const sink = await Sinks.openSink({ format: FS.formatById("mp3_320"), sampleRate: SR, frames: L.length, writer }, env);
  await feed(sink, L, R);
  const res = await sink.close();
  assert.equal(res.file.size, frames * 960, "every chunk reached the file");
  assert.equal(res.decoded.frames, frames * 1152);
  assert.ok(Math.abs(res.decoded.samplePeakDb - 20 * Math.log10(0.25)) < 1e-6);
});

// The real FLAC worker script, run in this process with a stand-in for the worker's `self`.
function inProcessFlacWorker() {
  const Flac = require("../public/js/live-stream-flac");
  const src = fs.readFileSync(path.join(JS, "live-stream-flac-worker.js"), "utf8");
  return class FakeWorker {
    constructor() {
      const page = this;
      this.self = {
        LiveStreamFlac: null,
        postMessage: (msg) => setImmediate(() => page.onmessage && page.onmessage({ data: msg }))
      };
      const importScripts = () => { this.self.LiveStreamFlac = Flac; };
      new Function("self", "importScripts", src)(this.self, importScripts);
    }
    postMessage(msg) {
      setImmediate(() => this.self.onmessage({ data: msg }));
    }
    terminate() {
      this.terminated = true;
    }
  };
}

test("FLAC sink: the worker's file decodes to exactly the quantised master, checked again from the 'disk'", async () => {
  const Flac = require("../public/js/live-stream-flac");
  const env = Object.assign({}, env0, { LiveStreamFlac: Flac, Worker: inProcessFlacWorker() });
  const [L, R] = music(SR * 3 + 4321, 13);
  for (const fmt of ["flac_24", "flac_16"]) {
    const writer = fakeWriter(`final-master.flac`);
    const progress = [];
    const sink = await Sinks.openSink({ format: FS.formatById(fmt), sampleRate: SR, frames: L.length, writer, tags: { TITLE: "Śrī Rāma Bhajan", DATE: "2026-11-28" }, onVerifyProgress: (f) => progress.push(f) }, env);
    await feed(sink, L, R);
    const res = await sink.close();
    assert.equal(res.lossless.verified, true, res.lossless.detail);
    assert.ok(progress.length > 0 && progress[progress.length - 1] === 1);
    assert.ok(writer.patches >= 1, "STREAMINFO patched at the end");
    const dec = Flac.decode(new Uint8Array(await res.file.arrayBuffer()));
    assert.equal(dec.totalSamples, L.length);
    assert.equal(dec.computedMd5Hex, dec.md5Hex);
    assert.equal(dec.tags.TITLE, "Śrī Rāma Bhajan");
    if (fmt === "flac_24") {
      assert.deepEqual(Array.from(dec.samples[0]), Array.from(Sinks.floatToInt24(L)));
      assert.deepEqual(Array.from(dec.samples[1]), Array.from(Sinks.floatToInt24(R)));
    } else {
      let worst = 0;
      for (let i = 0; i < L.length; i++) worst = Math.max(worst, Math.abs(dec.samples[0][i] - L[i] * 32767), Math.abs(dec.samples[1][i] - R[i] * 32767));
      assert.ok(worst <= 1.5, `16-bit: within the TPDF dither of the master (${worst.toFixed(2)} LSB)`);
    }
    assert.ok(res.file.size < L.length * 2 * (fmt === "flac_24" ? 3 : 2), "smaller than PCM");
  }
});

test("probing encoders: what the browser offers decides the formats", async () => {
  const wc = fakeWebCodecs({ frameSize: 960, delay: 0, description: new Uint8Array(0) });
  const probe = await Sinks.probeEncoders(Object.assign({}, env0, wc));
  assert.deepEqual([probe.opus, probe.aac], [true, true]);
  assert.deepEqual(await Sinks.probeEncoders(Object.assign({}, env0, { AudioEncoder: null })), { aac: false, opus: false });
  const avail = FS.availableFormats({ opus: true, aac: false });
  assert.equal(avail.filter((f) => !f.available).every((f) => f.needs === "aac"), true);
});
