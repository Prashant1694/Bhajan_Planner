// The export on several cores (public/js/live-stream-parallel-mix.js). Tracks rendered by segment workers
// (run in-process here, through the same segment server a Web Worker runs) must give the one-thread mix bit
// for bit, with the stems read page by page from their WAV files (live-stream-paged-pcm.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const Dsp = require("../public/js/live-stream-dsp");
const Schema = require("../public/js/live-stream-schema");
require("../public/js/live-stream-fx-core");
const Engine = require("../public/js/live-stream-daw-engine");
const Mixer = require("../public/js/live-stream-mixer");
const Mix = require("../public/js/live-stream-mix-engine");
const DawMedia = require("../public/js/live-stream-daw-media");
const Paged = require("../public/js/live-stream-paged-pcm");
const Par = require("../public/js/live-stream-parallel-mix");
const MasterStream = require("../public/js/live-stream-master-stream");

const SR = 48000;

function wavBlob(channels, bits, format, frames, sampleAt) {
  const bps = bits / 8;
  const block = bps * channels;
  const bytes = new Uint8Array(44 + frames * block);
  const dv = new DataView(bytes.buffer);
  bytes.set([82, 73, 70, 70], 0);
  dv.setUint32(4, 36 + frames * block, true);
  bytes.set([87, 65, 86, 69, 102, 109, 116, 32], 8);
  dv.setUint32(16, 16, true);
  dv.setUint16(20, format, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, SR, true);
  dv.setUint32(28, SR * block, true);
  dv.setUint16(32, block, true);
  dv.setUint16(34, bits, true);
  bytes.set([100, 97, 116, 97], 36);
  dv.setUint32(40, frames * block, true);
  for (let i = 0; i < frames; i += 1) {
    for (let c = 0; c < channels; c += 1) {
      const p = 44 + i * block + c * bps;
      const x = sampleAt(i, c); // -1..1
      if (format === 3) dv.setFloat32(p, x, true);
      else if (bits === 16) dv.setInt16(p, Math.max(-32768, Math.min(32767, Math.round(x * 32768))), true);
      else if (bits === 32) dv.setInt32(p, Math.max(-2147483648, Math.min(2147483647, Math.round(x * 2147483648))), true);
      else {
        const v = Math.max(-8388608, Math.min(8388607, Math.round(x * 8388608))) & 0xffffff;
        bytes[p] = v & 0xff;
        bytes[p + 1] = (v >> 8) & 0xff;
        bytes[p + 2] = (v >> 16) & 0xff;
      }
    }
  }
  return new Blob([bytes]);
}

// A bhajan-like stem: a phrase-shaped tone plus noise. grid16 puts every 24-bit sample on the 16-bit grid.
function stemFile(seconds, seed, grid16) {
  const frames = Math.round(seconds * SR);
  let x = seed >>> 0;
  return wavBlob(1, 24, 1, frames, (i) => {
    x = (x * 1664525 + 1013904223) >>> 0;
    const env = 0.5 + 0.5 * Math.sin(i / 9000 + seed);
    let v = 0.35 * env * Math.sin(i * (0.03 + seed * 0.001)) + 0.05 * (x / 4294967296 - 0.5);
    if (grid16) v = Math.round(v * 32768) / 32768;
    return v;
  });
}

const fakeCtx = {
  sampleRate: SR,
  createBuffer(ch, len, sr) {
    const arrs = Array.from({ length: ch }, () => new Float32Array(len));
    return { numberOfChannels: ch, length: len, sampleRate: sr, duration: len / sr, getChannelData: (c) => arrs[c], copyToChannel: (src, c, off) => arrs[c].set(src, off) };
  }
};

// The live console's chain, as "Import live mixer" builds it, plus edits and automation.
function project(seconds, opts) {
  const o = opts || {};
  const st = Engine.createInitialState();
  Engine.addSource(st, { id: "src", name: "take", duration: seconds, sampleRate: SR, hasTwoTracks: true });
  Engine.appendClip(st, { sourceId: "src", duration: seconds });
  Engine.splitAt(st, seconds * 0.45);
  st.clips[0].gainDb = -1.5;
  st.clips[1].fadeInSec = 0.25;
  st.clips[1].fadeOutSec = 0.6;
  const cfg = Schema.normalizeStudioConfig({});
  const voc = Dsp.liveStripToConsoleSlots(Dsp.mapLiveChannelToStrip("vocal", cfg.vocal));
  const inst = Dsp.liveStripToConsoleSlots(Dsp.mapLiveChannelToStrip("inst", cfg.inst));
  const mst = Dsp.mapLiveMasterToStrip(cfg.master);
  const mslots = Dsp.liveStripToConsoleSlots({ eq: mst.eq, dynamics: mst.dynamics });
  const [t1, t2] = st.tracks;
  t1.fxRack = [];
  t2.fxRack = [];
  st.masterTrack.fxRack = [];
  Engine.addTrackFx(st, t1.id, "console_eq", { params: voc.eqParams });
  Engine.addTrackFx(st, t1.id, "console_dynamics", { params: voc.dynamicsParams });
  const rev = Engine.addTrackFx(st, t1.id, "reverb", { wet: 18, decay: 1.4, preDelayMs: 18 });
  Engine.addTrackFx(st, t2.id, "console_eq", { params: inst.eqParams });
  Engine.addTrackFx(st, t2.id, "console_dynamics", { params: inst.dynamicsParams });
  Engine.addTrackFx(st, "master", "console_eq", { params: mslots.eqParams });
  Engine.addTrackFx(st, "master", "console_dynamics", { params: mslots.dynamicsParams });
  t1.pan = -20;
  t2.gain = 85;
  Mixer.addAutomationClip(st, { ownerId: t1.id, param: "gain" }, [{ t: 0, v: 100 }, { t: seconds * 0.5, v: 70 }, { t: seconds, v: 110 }]);
  Mixer.addAutomationClip(st, { ownerId: t1.id, slotId: rev.id, param: "wetDry" }, [{ t: 0, v: 100 }, { t: seconds, v: 40 }]);
  if (o.sends) {
    const bus = Mixer.addBus(st, { name: "Hall" });
    Engine.addTrackFx(st, bus.id, "reverb", { wet: 100, decay: 2.2, preDelayMs: 30 });
    Mixer.addSend(st, t2.id, bus.id, { levelDb: -14, pre: true });
    Mixer.setStrip(st, t2.id, { faderDb: -2, postPan: 15, stereoSeparation: -20 });
  }
  if (o.latency) {
    // a look-ahead limiter on the master and on the instruments: delay compensation in play
    Engine.addTrackFx(st, "master", "limiter", {});
    Engine.addTrackFx(st, t2.id, "limiter", {});
  }
  return st;
}

async function stemsFor(seconds, grid16) {
  const f1 = stemFile(seconds, 1, grid16);
  const f2 = stemFile(seconds, 2, grid16);
  const ch1 = await DawMedia.decodeWavCompact(f1, { sampleRate: SR });
  const ch2 = await DawMedia.decodeWavCompact(f2, { sampleRate: SR });
  return {
    sources: { src: { hasTwoTracks: true, ch1, ch2, stereo: null } },
    files: { src: { hasTwoTracks: true, ch1: { file: f1 }, ch2: { file: f2 }, stereo: null } },
    kinds: [ch1.kind, ch2.kind]
  };
}

// A segment worker in this process: the same server a Web Worker runs, with its own copy of the project.
function inProcessStages(log, pageFrames) {
  return async (initMsg) => {
    const server = Par.createSegmentServer({
      openSource: async (desc, sr) => {
        const pcm = await Paged.PagedPcm.open(desc.file, { sampleRate: sr, pageFrames });
        log.opened += 1;
        return pcm;
      }
    });
    await server.handle(Object.assign({}, initMsg, { state: structuredClone(initMsg.state) }));
    log.stages += 1;
    return {
      call: (msg) => { log.calls += 1; return server.handle(msg); },
      terminate: () => { log.terminated += 1; }
    };
  };
}

async function renderBoth(st, stems, opts) {
  const o = opts || {};
  const frames = Math.round((o.seconds + 2) * SR);
  const piece = o.piece || SR * 4;
  const serial = Mix.createMixRenderer({ state: st, sources: stems.sources, sampleRate: SR });
  serial.seek(0);
  const plan = Par.planParallel(st, { sampleRate: SR, sources: stems.sources, fileOf: (id) => stems.files[id] || null, maxWorkers: o.maxWorkers || 4 });
  assert.ok(plan, "something to run in parallel");
  const log = { opened: 0, stages: 0, calls: 0, terminated: 0 };
  const par = Par.createParallelRenderer({ state: st, sources: stems.sources, sampleRate: SR, plan, startStage: inProcessStages(log, o.pageFrames), chunkFrames: o.chunkFrames });
  par.seek(0);
  const a = { left: new Float32Array(frames), right: new Float32Array(frames) };
  const b = { left: new Float32Array(frames), right: new Float32Array(frames) };
  for (let done = 0; done < frames; done += piece) {
    const n = Math.min(piece, frames - done);
    serial.renderInto(a.left, a.right, done, n);
    await par.prepare(n);
    par.renderInto(b.left, b.right, done, n);
  }
  par.dispose();
  return { a, b, plan, log, latency: serial.latency };
}

function firstDifference(a, b) {
  for (let i = 0; i < a.left.length; i += 1) {
    if (a.left[i] !== b.left[i] || a.right[i] !== b.right[i]) return { at: i, l: [a.left[i], b.left[i]], r: [a.right[i], b.right[i]] };
  }
  return null;
}

test("PagedPcm gives the DAW decoder's samples for every WAV kind, across page boundaries", async () => {
  const frames = 30011;
  const kinds = [
    [1, 24, 1], [1, 16, 1], [2, 24, 1], [2, 16, 1], [1, 32, 1], [2, 32, 3]
  ];
  for (const [channels, bits, format] of kinds) {
    const file = wavBlob(channels, bits, format, frames, (i, c) => 0.6 * Math.sin(i * (0.01 + c * 0.003)) + 0.01 * Math.cos(i * 1.7));
    const ref = await DawMedia.decodeWavProgressive(file, fakeCtx);
    const pcm = await Paged.PagedPcm.open(file, { sampleRate: SR, pageFrames: 4096, keepPages: 2 });
    assert.equal(pcm.length, frames);
    assert.equal(pcm.numberOfChannels, Math.min(2, channels));
    for (const [a, b] of [[0, 4096], [4000, 4200], [8190, 12300], [29990, 30011], [0, frames]]) {
      await pcm.ensure(a, b);
      const v = pcm.view(a, b);
      for (let i = a; i < b; i += 1) {
        assert.equal(v.L[i - v.base], ref.getChannelData(0)[i], `${channels}ch ${bits}-bit frame ${i}`);
        if (channels > 1) assert.equal(v.R[i - v.base], ref.getChannelData(1)[i]);
      }
    }
    assert.ok(pcm.pages.size <= 8, "the cache stays bounded");
  }
  await assert.rejects(Paged.PagedPcm.open(wavBlob(1, 24, 1, 100, () => 0), { sampleRate: 44100 }).then((p) => { if (p === null) throw new Error("refused"); }), /refused/);
});

test("planParallel: heavy racks split in two, tracks it cannot run stay on the page", async () => {
  const st = project(3);
  const stems = await stemsFor(3, true);
  const plan = Par.planParallel(st, { sampleRate: SR, sources: stems.sources, fileOf: (id) => stems.files[id], maxWorkers: 4 });
  const byId = Object.fromEntries(plan.tracks.map((t) => [t.stripId, t]));
  assert.deepEqual(byId["track-1"].segments.map((s) => [s.fromSlot, s.toSlot]), [[0, 2], [2, 3]], "the reverb gets a worker of its own");
  assert.deepEqual(byId["track-2"].segments.map((s) => [s.fromSlot, s.toSlot]), [[0, 2]]);
  assert.equal(plan.workers, 3);

  const one = Par.planParallel(st, { sampleRate: SR, sources: stems.sources, fileOf: (id) => stems.files[id], maxWorkers: 1 });
  assert.deepEqual(one.tracks.map((t) => [t.stripId, t.segments.length]), [["track-1", 1]], "one worker: the heaviest track, whole");

  assert.equal(Par.planParallel(st, { sampleRate: SR, sources: stems.sources, fileOf: () => null, maxWorkers: 4 }), null, "no files: nothing for workers");

  const keyed = project(3);
  const comp = Engine.addTrackFx(keyed, "track-2", "compressor");
  Mixer.setSidechain(keyed, "track-2", comp.id, "track-1");
  const p2 = Par.planParallel(keyed, { sampleRate: SR, sources: stems.sources, fileOf: (id) => stems.files[id], maxWorkers: 4 });
  assert.deepEqual(p2.tracks.map((t) => t.stripId), ["track-1"]);
  assert.ok(p2.skipped.some((s) => s.stripId === "track-2" && /sidechain/.test(s.reason)));

  const frozen = Par.planParallel(st, { sampleRate: SR, sources: stems.sources, fileOf: (id) => stems.files[id], maxWorkers: 4, frozen: { "track-1": [new Float32Array(10)] } });
  assert.deepEqual(frozen.tracks.map((t) => t.stripId), ["track-2"]);
});

test("the parallel mix equals the one-thread mix bit for bit (live chain, automation, edits)", async () => {
  const seconds = 6;
  const st = project(seconds);
  const stems = await stemsFor(seconds, true);
  assert.deepEqual(stems.kinds, ["int16", "int16"], "the main side holds compact stems; workers read the files");
  const { a, b, log } = await renderBoth(st, stems, { seconds, pageFrames: 30000, chunkFrames: 256 * 40, piece: 70001 });
  assert.equal(firstDifference(a, b), null);
  assert.ok(log.calls > 10 && log.stages === 3);
  assert.equal(log.terminated, 3, "dispose ends every worker");
  let energy = 0;
  for (let i = 0; i < a.left.length; i += 1) energy += a.left[i] * a.left[i];
  assert.ok(energy > 100, "not silence");
});

test("bit for bit with sends to a bus, the post strip, delay compensation and float (off-grid) stems", async () => {
  const seconds = 5;
  const st = project(seconds, { sends: true, latency: true });
  const stems = await stemsFor(seconds, false);
  assert.deepEqual(stems.kinds, ["float32", "float32"]);
  const { a, b, latency, plan } = await renderBoth(st, stems, { seconds, pageFrames: 1 << 18, chunkFrames: 256 * 750 });
  assert.ok(latency > 0, "look-ahead limiters: the mix runs late and is compensated");
  assert.equal(plan.tracks.length, 2);
  assert.equal(firstDifference(a, b), null);
});

test("MasterStream with the parallel renderer writes the same master as the one-thread export", async () => {
  const seconds = 5;
  const st = project(seconds, { latency: true });
  const stems = await stemsFor(seconds, true);
  const totalFrames = Math.round((seconds + 2) * SR);
  const exportWith = async (makeRenderer) => {
    const out = { left: [], right: [] };
    const res = await MasterStream.renderMaster({
      makeRenderer,
      totalFrames,
      sampleRate: SR,
      targetLufs: -16,
      ceilingDb: -1,
      openSink: () => ({ write(L, R) { out.left.push(Float32Array.from(L)); out.right.push(Float32Array.from(R)); }, close() { return {}; }, abort() { out.left = []; out.right = []; } }),
      yieldFn: () => Promise.resolve()
    });
    const cat = (parts) => { const all = new Float32Array(parts.reduce((s, p) => s + p.length, 0)); let o = 0; parts.forEach((p) => { all.set(p, o); o += p.length; }); return all; };
    return { left: cat(out.left), right: cat(out.right), res };
  };
  const serial = await exportWith(() => Mix.createMixRenderer({ state: st, sources: stems.sources, sampleRate: SR }));
  const log = { opened: 0, stages: 0, calls: 0, terminated: 0 };
  const plan = Par.planParallel(st, { sampleRate: SR, sources: stems.sources, fileOf: (id) => stems.files[id], maxWorkers: 4 });
  const parallel = await exportWith(() => Par.createParallelRenderer({ state: st, sources: stems.sources, sampleRate: SR, plan, startStage: inProcessStages(log) }));
  assert.equal(serial.left.length, parallel.left.length);
  assert.equal(firstDifference(serial, parallel), null);
  assert.equal(serial.res.gainDb, parallel.res.gainDb);
  assert.equal(log.terminated, log.stages, "every pass disposes its workers");
});

test("a worker that fails makes the export fail; it is never mixed in as silence", async () => {
  const seconds = 3;
  const st = project(seconds);
  const stems = await stemsFor(seconds, true);
  const plan = Par.planParallel(st, { sampleRate: SR, sources: stems.sources, fileOf: (id) => stems.files[id], maxWorkers: 4 });
  let calls = 0;
  const broken = async () => ({
    call: async () => { calls += 1; if (calls > 3) throw new Error("worker crashed"); return { left: new Float64Array(Par.CHUNK_FRAMES), right: new Float64Array(Par.CHUNK_FRAMES) }; },
    terminate() { }
  });
  const r = Par.createParallelRenderer({ state: st, sources: stems.sources, sampleRate: SR, plan, startStage: broken });
  r.seek(0);
  const L = new Float32Array(SR * 4);
  const R = new Float32Array(SR * 4);
  await assert.rejects(async () => {
    for (let k = 0; k < 4; k += 1) {
      await r.prepare(SR * 4);
      r.renderInto(L, R, 0, SR * 4);
    }
  }, /worker crashed/);
  r.dispose();
});

test("tracks in workers and a VST3 slot streamed on the master: the one-thread pre-rendered mix, bit for bit", async () => {
  const Vst3 = require("../public/js/live-stream-vst3");
  const transport = () => {
    const sessions = new Map();
    let next = 1;
    return {
      request(op, fields) {
        if (op === "vst3-open") { const id = `s${next++}`; sessions.set(id, { y: [0, 0], held: [] }); return Promise.resolve({ ok: true, session: id, plugin: { name: fields.path } }); }
        if (op === "vst3-close") { sessions.delete(fields.session); return Promise.resolve({ ok: true }); }
        return Promise.reject(new Error(op));
      },
      binaryRequest(h, bytes) {
        const s = sessions.get(h.session);
        const x = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        for (let i = 0; i < x.length; i += 2) {
          s.y[0] = 0.6 * s.y[0] + 0.4 * x[i];
          s.y[1] = 0.6 * s.y[1] + 0.4 * x[i + 1];
          s.held.push(Math.fround(s.y[0]), Math.fround(s.y[1]));
        }
        const out = Float32Array.from(s.held.splice(0, Math.max(0, s.held.length - (h.last ? 0 : 256))));
        return Promise.resolve(new Uint8Array(out.buffer));
      }
    };
  };
  const seconds = 4;
  const st = project(seconds);
  st.masterTrack.fxRack.push(Object.assign(Vst3.createVst3Slot({ path: "C:/VST3/Glue.vst3", name: "Glue" }), { wetDry: 70 }));
  const stems = await stemsFor(seconds, true);
  const frames = Math.round((seconds + 2) * SR);

  const pre = await Vst3.renderExternalFx({ state: st, sources: stems.sources, sampleRate: SR, frames, client: Vst3.createVst3Client(transport()) });
  const serial = Mix.createMixRenderer({ state: st, sources: stems.sources, sampleRate: SR, prefix: pre.prefix });
  serial.seek(0);

  const shape = { master: { audio: null, slots: st.masterTrack.fxRack.length } };
  const plan = Par.planParallel(st, { sampleRate: SR, sources: stems.sources, fileOf: (id) => stems.files[id], maxWorkers: 4, prefix: shape });
  assert.equal(plan.tracks.length, 2, "both tracks still go to workers");
  const streamed = Vst3.createStreamedExternalFx({ state: st, sources: stems.sources, sampleRate: SR, frames, client: Vst3.createVst3Client(transport()) });
  const log = { opened: 0, stages: 0, calls: 0, terminated: 0 };
  const par = Par.createParallelRenderer({ state: st, sources: stems.sources, sampleRate: SR, prefix: streamed.prefix, plan, startStage: inProcessStages(log) });
  par.seek(0);
  const a = { left: new Float32Array(frames), right: new Float32Array(frames) };
  const b = { left: new Float32Array(frames), right: new Float32Array(frames) };
  for (let done = 0; done < frames; done += SR * 4) {
    const n = Math.min(SR * 4, frames - done);
    serial.renderInto(a.left, a.right, done, n);
    await streamed.prepare(par, n);
    await par.prepare(n);
    par.renderInto(b.left, b.right, done, n);
  }
  par.dispose();
  await streamed.close();
  assert.equal(firstDifference(a, b), null);
});
