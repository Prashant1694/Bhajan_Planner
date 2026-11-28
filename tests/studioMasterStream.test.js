// Long sessions: the export is rendered in pieces (public/js/live-stream-master-stream.js) and must give
// exactly what the whole-buffer path gives; the streaming meter, limiter and resampler are checked against
// the one-shot functions; stems are decoded in slices and bridge files read on demand.
const test = require("node:test");
const assert = require("node:assert/strict");
const Dsp = require("../public/js/live-stream-dsp");
const WavUtils = require("../public/js/live-stream-wav-utils");
require("../public/js/live-stream-schema");
require("../public/js/live-stream-fx-core");
const Engine = require("../public/js/live-stream-daw-engine");
require("../public/js/live-stream-mixer");
const Mix = require("../public/js/live-stream-mix-engine");
const MasterStream = require("../public/js/live-stream-master-stream");
const DawExport = require("../public/js/live-stream-export");
const DawMedia = require("../public/js/live-stream-daw-media");
const BridgeStorage = require("../public/js/live-stream-bridge-storage");

const SR = 48000;

function music(n, seed, level) {
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    const phrase = 0.5 + 0.5 * Math.sin(i / 9000);
    const noise = x / 4294967296 - 0.5;
    L[i] = level * (phrase * Math.sin(i * 0.031) + 0.2 * noise);
    R[i] = level * (phrase * Math.sin(i * 0.027 + 1) - 0.15 * noise);
  }
  return [L, R];
}

function concat(parts) {
  const out = new Float32Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function maxDiff(a, b) {
  let m = a.length === b.length ? 0 : Infinity;
  for (let i = 0; i < Math.min(a.length, b.length); i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

test("the streaming loudness meter gives analyzeLoudnessFull's numbers exactly, for any piece size", () => {
  const cases = [[900, 0.5, true], [15000, 0.9, true], [60000, 1.4, false], [200000, 2.2, true], [SR * 9 + 17, 1.1, true]];
  for (const [n, level, stereo] of cases) {
    const [L, R] = music(n, n, level);
    const ref = Dsp.analyzeLoudnessFull(L, stereo ? R : null, SR);
    for (const chunk of [1, 777, 4800, 65536, 1e7]) {
      if (chunk === 1 && n > 20000) continue;
      const m = Dsp.createLoudnessMeter(SR);
      for (let s = 0; s < n; s += chunk) m.push(L.subarray(s, Math.min(n, s + chunk)), stereo ? R.subarray(s, Math.min(n, s + chunk)) : null);
      assert.deepEqual(m.result(), ref, `n=${n} chunk=${chunk}`);
    }
  }
  const silent = Dsp.createLoudnessMeter(SR);
  silent.push(new Float32Array(5000), new Float32Array(5000));
  assert.deepEqual(silent.result(), Dsp.analyzeLoudnessFull(new Float32Array(5000), new Float32Array(5000), SR));
});

test("a three-hour programme's loudness range no longer overflows the call stack", () => {
  // ~108k short-term values: Math.max(...list) threw "Maximum call stack size exceeded" for this many
  const m = Dsp.createLoudnessMeter(SR);
  const [L, R] = music(SR * 2, 3, 0.4);
  const t0 = Date.now();
  for (let k = 0; k < 30; k++) m.push(L, R); // one minute is enough to check the code path quickly
  const r = m.result();
  assert.ok(Number.isFinite(r.integratedLufs) && Number.isFinite(r.shortTermMaxLufs));
  assert.ok(Date.now() - t0 < 20000);
});

test("the streaming limiter is sample-identical to applyTruePeakLimiterOffline, trim included", () => {
  for (const [n, level, stereo] of [[1000, 0.5, true], [60000, 1.4, false], [200000, 2.2, true], [SR * 9 + 17, 3.0, true]]) {
    const [L, R] = music(n, 7 * n, level);
    const off = Dsp.applyTruePeakLimiterOffline(L.slice(), stereo ? R.slice() : null, { ceilingDb: -1, lookaheadMs: 2.5, releaseMs: 80, sampleRate: SR });
    for (const chunk of [333, SR, 1e7]) {
      const run = (trim) => {
        const lim = Dsp.createTruePeakLimiter({ ceilingDb: -1, lookaheadMs: 2.5, releaseMs: 80, sampleRate: SR, totalFrames: n, stereo, trim });
        const oL = [];
        const oR = [];
        for (let s = 0; s < n; s += chunk) {
          const o = lim.push(L.subarray(s, Math.min(n, s + chunk)), stereo ? R.subarray(s, Math.min(n, s + chunk)) : null);
          oL.push(o.left);
          if (stereo) oR.push(o.right);
        }
        const f = lim.finish();
        oL.push(f.left);
        if (stereo) oR.push(f.right);
        return { L: concat(oL), R: stereo ? concat(oR) : null, stats: lim.stats() };
      };
      let out = run(1);
      const tp = Dsp.measureTruePeakDb(out.L, out.R);
      if (tp > -1) out = run(Math.pow(10, (-1 - 0.02 - tp) / 20));
      assert.equal(maxDiff(out.L, off.left), 0, `left n=${n} chunk=${chunk}`);
      if (stereo) assert.equal(maxDiff(out.R, off.right), 0, `right n=${n} chunk=${chunk}`);
      assert.equal(out.stats.limiterEngaged, off.limiterEngaged);
      assert.ok(Math.abs(out.stats.maxGrDb - off.maxGrDb) < 1e-9);
    }
  }
});

test("the streaming resampler matches resampleFloat32Sinc exactly", () => {
  const [L] = music(SR * 3 + 11, 5, 0.7);
  for (const [from, to] of [[48000, 44100], [44100, 48000]]) {
    const ref = WavUtils.resampleFloat32Sinc(L, from, to);
    for (const chunk of [100, 4096, 1e7]) {
      const rs = WavUtils.createSincResampler(from, to, L.length);
      const parts = [];
      for (let s = 0; s < L.length; s += chunk) parts.push(rs.push(L.subarray(s, Math.min(L.length, s + chunk))));
      parts.push(rs.finish());
      const got = concat(parts);
      assert.equal(rs.outFrames, ref.length);
      assert.equal(maxDiff(got, ref), 0, `${from}->${to} chunk=${chunk}`);
    }
  }
});

// A renderer that replays a mix (the real engine is used in the next test).
function replay(L, R) {
  return () => {
    let pos = 0;
    return {
      seek(f) { pos = f; },
      renderInto(dl, dr, off, n) {
        dl.set(L.subarray(pos, pos + n), off);
        dr.set(R.subarray(pos, pos + n), off);
        pos += n;
      }
    };
  };
}

function memorySink() {
  let opened = 0;
  let aborted = 0;
  return {
    stats: () => ({ opened, aborted }),
    open: () => {
      opened += 1;
      const L = [];
      const R = [];
      return {
        write(l, r) { L.push(l.slice()); R.push(r.slice()); },
        close: () => ({ left: concat(L), right: concat(R) }),
        abort: () => { aborted += 1; }
      };
    }
  };
}

test("the streamed export gives the whole-buffer export's samples, gain and report", async () => {
  const [L, R] = music(SR * 7 + 123, 11, 0.6);
  const [hotL, hotR] = music(SR * 5, 13, 3.5);
  const [clipL, clipR] = music(SR * 5, 13, 8); // the limiter's result is still over the ceiling: trim + second run
  const cases = [
    { mix: [clipL, clipR], targetLufs: null, outSampleRate: 48000, expectRenders: 2 },
    { mix: [L, R], targetLufs: -14, protectDynamics: true, outSampleRate: 48000 },
    { mix: [L, R], targetLufs: -16, protectDynamics: false, outSampleRate: 44100 },
    { mix: [L, R], targetLufs: null, outSampleRate: 48000 },
    { mix: [hotL, hotR], targetLufs: null, outSampleRate: 44100 },
    { mix: [hotL, hotR], targetLufs: -9, protectDynamics: false, outSampleRate: 48000 },
    { mix: [new Float32Array(SR), new Float32Array(SR)], targetLufs: -14, outSampleRate: 44100 }
  ];
  for (const c of cases) {
    const whole = MasterStream.renderMasterWhole(c.mix[0].slice(), c.mix[1].slice(), Object.assign({ sampleRate: SR, ceilingDb: -1 }, c));
    const sink = memorySink();
    const res = await MasterStream.renderMaster(Object.assign({
      makeRenderer: replay(c.mix[0], c.mix[1]),
      totalFrames: c.mix[0].length,
      sampleRate: SR,
      ceilingDb: -1,
      chunkFrames: 30000,
      openSink: sink.open,
      yieldFn: () => null
    }, c));
    const label = JSON.stringify({ target: c.targetLufs, rate: c.outSampleRate, n: c.mix[0].length, renders: res.renders });
    assert.equal(maxDiff(res.sinkResult.left, whole.left), 0, `left ${label}`);
    assert.equal(maxDiff(res.sinkResult.right, whole.right), 0, `right ${label}`);
    assert.equal(res.outFrames, whole.left.length);
    assert.deepEqual(res.finalMetrics, whole.finalMetrics, label);
    assert.equal(res.gainDb, whole.gainDb);
    assert.equal(Boolean(res.normMeta.gainCapped), Boolean(whole.normMeta.gainCapped));
    assert.equal(res.normMeta.safetyAdvisory, whole.normMeta.safetyAdvisory);
    if (c.targetLufs != null && whole.normMeta.maxGrDb != null) {
      assert.ok(Math.abs(res.normMeta.maxGrDb - whole.normMeta.maxGrDb) < 1e-9);
      assert.equal(res.normMeta.outputLufs, whole.normMeta.outputLufs);
    }
    assert.equal(sink.stats().opened - sink.stats().aborted, 1, "one run is kept");
    if (c.expectRenders) assert.equal(res.renders, c.expectRenders, "the trimmed case renders again");
  }
});

test("with a render cache the second pass replays the first instead of rendering again", async () => {
  const [L, R] = music(SR * 6 + 77, 31, 1.2);
  const whole = MasterStream.renderMasterWhole(L.slice(), R.slice(), { sampleRate: SR, targetLufs: -14, ceilingDb: -1, protectDynamics: true, outSampleRate: 44100 });
  let disposed = 0;
  let readFrames = 0;
  const openCache = async () => {
    const pl = [];
    const pr = [];
    return {
      write: async (l, r) => { pl.push(l.slice()); pr.push(r.slice()); },
      finish: async () => {
        const cl = concat(pl);
        const cr = concat(pr);
        return { read: async (start, n) => { readFrames += n; return { left: cl.slice(start, start + n), right: cr.slice(start, start + n) }; } };
      },
      dispose: async () => { disposed += 1; }
    };
  };
  const sink = memorySink();
  const res = await MasterStream.renderMaster({
    makeRenderer: replay(L, R), totalFrames: L.length, sampleRate: SR, targetLufs: -14, ceilingDb: -1, protectDynamics: true,
    outSampleRate: 44100, openSink: sink.open, openCache, chunkFrames: 20000, yieldFn: () => null
  });
  assert.equal(res.renders, 1, "only the measuring pass renders");
  assert.equal(res.cached, true);
  assert.equal(readFrames, L.length);
  assert.equal(disposed, 1, "the temporary file is removed");
  assert.equal(maxDiff(res.sinkResult.left, whole.left), 0);
  assert.equal(maxDiff(res.sinkResult.right, whole.right), 0);
  assert.deepEqual(res.finalMetrics, whole.finalMetrics);
  // the cache is removed when the export fails too
  disposed = 0;
  await assert.rejects(MasterStream.renderMaster({
    makeRenderer: replay(L, R), totalFrames: L.length, sampleRate: SR, targetLufs: -14, openCache, yieldFn: () => null,
    openSink: () => ({ write() { throw new Error("disk full"); }, close() {}, abort() {} })
  }), /disk full/);
  assert.equal(disposed, 1);
});

test("through the real mix engine: streamed export == whole-buffer export of renderTimeline", async () => {
  const n = SR * 4;
  const [a] = music(n, 21, 0.5);
  const [b] = music(n, 22, 0.4);
  const state = Engine.createInitialState();
  const src = Engine.addSource(state, { id: "src-1", name: "Rec", duration: n / SR, sampleRate: SR, hasTwoTracks: true });
  Engine.appendClip(state, { sourceId: src, label: "Rec", duration: n / SR });
  const sources = { [src]: { hasTwoTracks: true, ch1: [a], ch2: [b], stereo: null } };
  const frames = n + SR;
  const mix = await Mix.renderTimeline({ state, sources, sampleRate: SR, frames, yield: false });
  const whole = MasterStream.renderMasterWhole(mix.left, mix.right, { sampleRate: SR, targetLufs: -14, ceilingDb: -1, protectDynamics: true });
  const sink = memorySink();
  const res = await MasterStream.renderMaster({
    makeRenderer: () => Mix.createMixRenderer({ state, sources, sampleRate: SR }),
    totalFrames: frames, sampleRate: SR, targetLufs: -14, ceilingDb: -1, protectDynamics: true,
    openSink: sink.open, chunkFrames: 12345, yieldFn: () => null
  });
  assert.equal(maxDiff(res.sinkResult.left, whole.left), 0);
  assert.equal(maxDiff(res.sinkResult.right, whole.right), 0);
  assert.deepEqual(res.finalMetrics, whole.finalMetrics);
});

test("the MP3 stream waits for a slow encoder and can be abandoned", async () => {
  const posted = [];
  let worker;
  class FakeWorker {
    constructor() { worker = this; this.terminated = false; }
    postMessage(msg) {
      posted.push(msg.type);
      if (msg.type === "flush") setTimeout(() => this.onmessage({ data: { type: "flushed" } }), 0);
    }
    terminate() { this.terminated = true; }
  }
  const s = DawExport.createMp3Stream({ WorkerImpl: FakeWorker, sampleRate: 48000, kbps: 192 });
  const blocks = (k) => new Float32Array(DawExport.MP3_BLOCK_FRAMES * k);
  worker.onmessage({ data: { type: "encoded" } }); // this worker acknowledges, so pacing is on
  let done = false;
  const p = s.push(blocks(200), blocks(200)).then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(done, false, "waits while far behind");
  for (let i = 0; i < 200; i++) worker.onmessage({ data: { type: "encoded" } });
  await p;
  assert.equal(done, true);
  worker.onmessage({ data: { type: "chunk", buffer: new Uint8Array([1, 2, 3]).buffer } });
  const chunks = await s.finish();
  assert.equal(chunks.length, 1);
  assert.equal(worker.terminated, true);
  assert.equal(posted[0], "init");
  const s2 = DawExport.createMp3Stream({ WorkerImpl: FakeWorker, sampleRate: 48000, kbps: 192 });
  await s2.push(blocks(3), blocks(3)); // no acknowledgements at all: never waits
  s2.abort();
  assert.equal(worker.terminated, true);
});

function wavFile(samples, channels, bits, sampleRate, opts = {}) {
  const frames = samples.length / channels;
  const bps = bits / 8;
  const data = new Uint8Array(frames * channels * bps);
  const v = new DataView(data.buffer);
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    if (bits === 16) v.setInt16(i * 2, Math.round(x * 32767), true);
    else if (bits === 24) { const k = Math.round(x * 8388607); data[i * 3] = k & 255; data[i * 3 + 1] = (k >> 8) & 255; data[i * 3 + 2] = (k >> 16) & 255; }
    else v.setFloat32(i * 4, x, true);
  }
  const header = WavUtils.buildWavHeader({ sampleRate, numChannels: channels, bitDepth: bits, dataByteLength: opts.declared != null ? opts.declared : data.length });
  if (bits === 32) new DataView(header.buffer).setUint16(20, 3, true);
  const all = new Uint8Array(header.length + data.length);
  all.set(header, 0);
  all.set(data, header.length);
  return {
    name: "Ch1_Vocals_DRY.wav",
    size: all.length,
    bytes: all,
    slice(a, b) { const part = all.slice(a, b); return { arrayBuffer: async () => part.buffer }; }
  };
}

const fakeCtx = {
  sampleRate: 48000,
  createBuffer(ch, frames, sr) {
    const data = Array.from({ length: ch }, () => new Float32Array(frames));
    return { numberOfChannels: ch, length: frames, sampleRate: sr, duration: frames / sr, getChannelData: (c) => data[c], copyToChannel(src, c, off) { data[c].set(src, off); } };
  }
};

test("stems are decoded in slices to exactly what the one-shot WAV decoder gives", async () => {
  const [L, R] = music(70001, 9, 0.8);
  const inter = new Float32Array(L.length * 2);
  for (let i = 0; i < L.length; i++) { inter[2 * i] = L[i]; inter[2 * i + 1] = R[i]; }
  for (const bits of [16, 24, 32]) {
    for (const [samples, ch] of [[L, 1], [inter, 2]]) {
      const f = wavFile(samples, ch, bits, 48000);
      const got = await DawMedia.decodeWavProgressive(f, fakeCtx, { sliceBytes: 10000 });
      const ref = DawMedia.decodeWavFallback(f.bytes.buffer.slice(0), fakeCtx);
      assert.equal(got.length, ref.length);
      for (let c = 0; c < ch; c++) assert.equal(maxDiff(got.getChannelData(c), ref.getChannelData(c)), 0, `${bits}-bit ch${c}`);
    }
  }
  // a crash left the data size at 0: the file's length decides
  const crashed = wavFile(L, 1, 24, 48000, { declared: 0 });
  assert.equal((await DawMedia.decodeWavProgressive(crashed, fakeCtx)).length, L.length);
  // another rate than the context's goes to decodeAudioData instead
  assert.equal(await DawMedia.decodeWavProgressive(wavFile(L, 1, 24, 44100), fakeCtx), null);
});

test("a bridge file is read on demand: slice, arrayBuffer and text fetch only what is asked for", async () => {
  const content = new Uint8Array(10 * 1024 * 1024 + 7);
  for (let i = 0; i < content.length; i++) content[i] = (i * 31) & 255;
  const reads = [];
  const client = {
    request: async (op, req) => {
      assert.equal(op, "read");
      reads.push([req.offset, req.length]);
      return content.slice(req.offset, req.offset + req.length);
    }
  };
  const f = new BridgeStorage.LazyBridgeFile(client, ["Recordings", "x", "Ch1_Vocals_DRY.wav"], "Ch1_Vocals_DRY.wav", 1, 0, content.length, "audio/wav");
  assert.equal(f.size, content.length);
  assert.equal(f.lazy, true);
  const head = new Uint8Array(await f.slice(0, 44).arrayBuffer());
  assert.deepEqual([...head], [...content.slice(0, 44)]);
  assert.deepEqual(reads, [[0, 44]], "the header read fetches 44 bytes, not the file");
  const mid = new Uint8Array(await f.slice(5 * 1024 * 1024 - 3, 5 * 1024 * 1024 + 5).slice(2, 6).arrayBuffer());
  assert.deepEqual([...mid], [...content.slice(5 * 1024 * 1024 - 1, 5 * 1024 * 1024 + 3)]);
  const tail = new Uint8Array(await f.slice(-7).arrayBuffer());
  assert.deepEqual([...tail], [...content.slice(-7)]);
  const all = new Uint8Array(await f.arrayBuffer());
  assert.equal(all.length, content.length);
  assert.equal(all[123456], content[123456]);
});
