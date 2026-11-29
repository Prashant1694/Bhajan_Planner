/**
 * The export on several cores, bit for bit the same as the serial mix.
 *
 * A track's chain (its clips, volume and pan, then its effect rack) depends on nothing but its own clips, so
 * a worker can render it block by block on the mix's own clock (MixEngine `segment`), and the mix takes
 * those blocks in place of computing them (MixEngine `remote`). Delay compensation is computed on the whole
 * project in both, so every number is the same as in the one-thread mix. A heavy rack is split between two
 * workers (a pipeline: the first runs the clips and the first slots, the second the rest), and the mix
 * itself (buses, sends, the master) stays on the page.
 *
 * Workers read the stems from their files page by page (LiveStreamPagedPcm): nothing is copied, so a
 * three-hour session costs no extra memory. A track whose audio has no file (an edited clip in memory, an
 * imported MP3), a VST3 slot, a sidechain key into the rack, or a frozen track stays on the page.
 *
 *   const plan = ParallelMix.planParallel(state, { sampleRate, frozen, prefix, sources, fileOf, maxWorkers });
 *   const r = ParallelMix.createParallelRenderer({ ...same, plan, startStage });  // a renderer for MasterStream
 *   await r.prepare(frames); r.renderInto(L, R, 0, frames); ... r.dispose();
 *
 * createSegmentServer() is what each worker runs (live-stream-mix-worker.js); the tests run it in-process.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./live-stream-mix-engine"), require("./live-stream-mixer"), require("./live-stream-paged-pcm"));
  } else {
    root.LiveStreamParallelMix = factory(root.LiveStreamMixEngine, root.LiveStreamMixer, root.LiveStreamPagedPcm);
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function (MixEngine, Mixer, PagedPcmModule) {
  "use strict";

  const BLOCK = MixEngine.DEFAULT_BLOCK;
  const CHUNK_FRAMES = BLOCK * 750; // 192000 frames: 4 s at 48 kHz, whole blocks
  const AHEAD = 3;                   // chunks each pipeline may run ahead of the mix

  // Seconds of CPU per second of audio, roughly, per slot (measured in Phase 9 on the studio laptop). Only
  // the ratios matter: they decide which tracks are worth a worker and where a rack splits.
  const COST = {
    reverb: 1 / 34,
    console_dynamics: 1 / 75,
    compressor: 1 / 140,
    gate: 1 / 150,
    deesser: 1 / 150,
    limiter: 1 / 200,
    leveler: 1 / 200,
    saturation: 1 / 300,
    console_eq: 1 / 700,
    eq: 1 / 2000,
    delay: 1 / 1000,
    stereo_width: 1 / 2000
  };
  const CLIP_COST = 1 / 400;
  const MIN_TRACK_COST = 1 / 150; // lighter tracks are not worth a worker

  function slotCost(slot) {
    if (!slot || slot.enabled === false) return 0;
    const p = slot.params || {};
    if (slot.type === "eq" && (p.phase === "linear" || p.linearPhase)) return 1 / 60;
    if (slot.type === "saturation" && p.hq) return 1 / 120;
    return COST[slot.type] != null ? COST[slot.type] : 1 / 300;
  }

  // slots the bridge runs (FxCore.EXTERNAL_TYPES): they stay with the page's own VST3 path
  const isExternal = (slot) => Boolean(slot && slot.enabled !== false && slot.type === "vst3");

  /**
   * Which tracks go to workers, and where their racks split. options: { sampleRate, frozen, prefix, sources,
   * fileOf(srcId) -> descriptors | null, maxWorkers }. Returns { tracks: [{ stripId, segments: [{ fromSlot,
   * toSlot, cost }], cost }], workers, skipped: [{ stripId, reason }] } or null when nothing is worth it.
   */
  function planParallel(state, options) {
    const o = options || {};
    const sr = Number(o.sampleRate) || 48000;
    const maxWorkers = Math.max(0, Math.floor(Number(o.maxWorkers) || 0));
    if (maxWorkers < 1) return null;
    let probe;
    try {
      probe = MixEngine.createMixRenderer({ state, sources: o.sources || {}, sampleRate: sr, frozen: o.frozen, prefix: o.prefix });
      probe.seek(0);
    } catch (_) {
      return null;
    }
    const rackStart = probe.rackStart;
    const keyed = new Set(probe.sidechainTargets.map((t) => t.stripId));
    const skipped = [];
    const candidates = [];
    (state.tracks || []).forEach((t) => {
      const rack = Array.isArray(t.fxRack) ? t.fxRack : [];
      if ((o.frozen && o.frozen[t.id]) || (o.prefix && o.prefix[t.id]) || rackStart[t.id]) {
        skipped.push({ stripId: t.id, reason: "frozen or pre-rendered" });
        return;
      }
      if (rack.some(isExternal)) {
        skipped.push({ stripId: t.id, reason: "VST3 slot" });
        return;
      }
      if (keyed.has(t.id)) {
        skipped.push({ stripId: t.id, reason: "sidechain key into its rack" });
        return;
      }
      const srcIds = probe.stripSources(t.id);
      if (!srcIds.length) return; // no clips: nothing to render
      const files = {};
      for (const id of srcIds) {
        const f = typeof o.fileOf === "function" ? o.fileOf(id) : null;
        if (!f) {
          skipped.push({ stripId: t.id, reason: `source ${id} has no file a worker can read` });
          return;
        }
        files[id] = f;
      }
      const costs = rack.map(slotCost);
      const cost = CLIP_COST + costs.reduce((a, b) => a + b, 0);
      if (cost < MIN_TRACK_COST) return;
      candidates.push({ stripId: t.id, rackLength: rack.length, costs, cost, files });
    });
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.cost - a.cost);
    const tracks = [];
    let workers = 0;
    candidates.forEach((c) => {
      if (workers >= maxWorkers) {
        skipped.push({ stripId: c.stripId, reason: "no worker left" });
        return;
      }
      tracks.push({ stripId: c.stripId, cost: c.cost, files: c.files, costs: c.costs, segments: [{ fromSlot: 0, toSlot: c.rackLength, cost: c.cost }] });
      workers += 1;
    });
    // Everything runs at the pace of its slowest stage: the page's own share (buses, the master, tracks left
    // on the page) or one worker. While workers are left and the slowest stage is a whole rack, split it in
    // two where the slower half is lightest.
    const pageCost = pageShare(state, tracks.map((t) => t.stripId));
    while (workers < maxWorkers) {
      let worst = { cost: pageCost, track: null };
      tracks.forEach((t) => t.segments.forEach((s) => { if (s.cost > worst.cost) worst = { cost: s.cost, track: t }; }));
      const t = worst.track;
      if (!t || t.segments.length > 1) break; // the page is the limit, or that rack is split already
      let best = null;
      for (let k = 1; k < t.costs.length; k += 1) {
        const a = CLIP_COST + t.costs.slice(0, k).reduce((x, y) => x + y, 0);
        const b = t.costs.slice(k).reduce((x, y) => x + y, 0);
        if (b <= 0 || t.costs.slice(0, k).every((v) => v === 0)) continue;
        const slower = Math.max(a, b);
        if (!best || slower < best.slower) best = { k, a, b, slower };
      }
      if (!best || best.slower > t.cost * 0.9) break;
      t.segments = [{ fromSlot: 0, toSlot: best.k, cost: best.a }, { fromSlot: best.k, toSlot: t.costs.length, cost: best.b }];
      workers += 1;
    }
    tracks.forEach((t) => { delete t.costs; });
    return { tracks, workers, skipped, rackStart, pageCost };
  }

  // What stays on the page: every strip that is not a worker track (buses, the master, the rest), plus
  // summing, the loudness meter and the cache writes of the export.
  function pageShare(state, workerTracks) {
    const away = new Set(workerTracks);
    let cost = 1 / 300;
    const strips = [].concat(state.tracks || [], state.buses || [], [state.masterTrack || {}]);
    strips.forEach((s) => {
      if (away.has(s.id)) return;
      cost += 1 / 2000 + (Array.isArray(s.fxRack) ? s.fxRack.reduce((a, slot) => a + slotCost(slot), 0) : 0);
      if (state.tracks && state.tracks.includes(s)) cost += CLIP_COST;
    });
    return cost;
  }

  // ---------------------------------------------------------------------------------------------------
  // The worker side: one segment of one track
  // ---------------------------------------------------------------------------------------------------

  /** Chunks of 64-bit audio given with each render request, read block by block by the segment. */
  function createChunkInput() {
    const chunks = [];
    let firstFrame = 0;
    return {
      provider: true,
      push(left, right) { chunks.push({ left, right }); },
      read(pos, n, L, R) {
        while (chunks.length && pos >= firstFrame + chunks[0].left.length) {
          firstFrame += chunks[0].left.length;
          chunks.shift();
        }
        const c = chunks[0];
        if (!c || pos < firstFrame || pos + n > firstFrame + c.left.length) {
          throw new Error(`Segment input: frames ${pos}..${pos + n} have not arrived.`);
        }
        L.set(c.left.subarray(pos - firstFrame, pos - firstFrame + n));
        R.set(c.right.subarray(pos - firstFrame, pos - firstFrame + n));
      }
    };
  }

  /**
   * env.openSource(descriptor, sampleRate) -> a PagedPcm (or plain audio) for a source channel.
   * Messages: init { state, sampleRate, segment: { stripId, fromSlot, toSlot, hasInput }, rackStart,
   * sources: { srcId: { hasTwoTracks, ch1, ch2, stereo } (descriptors) }, chunkFrames } -> { ok }
   * render { input?: { left, right } } -> { left, right } (Float64Array, chunkFrames each)
   */
  function createSegmentServer(env) {
    let renderer = null;
    let input = null;
    let chunkFrames = CHUNK_FRAMES;
    return {
      async handle(msg) {
        if (msg.type === "init") {
          chunkFrames = Number(msg.chunkFrames) || CHUNK_FRAMES;
          if (chunkFrames % BLOCK !== 0) throw new Error(`Chunks must be whole blocks of ${BLOCK} frames.`);
          const sources = {};
          for (const [id, d] of Object.entries(msg.sources || {})) {
            const one = async (desc) => (desc ? env.openSource(desc, msg.sampleRate) : null);
            sources[id] = { hasTwoTracks: Boolean(d.hasTwoTracks), ch1: await one(d.ch1), ch2: await one(d.ch2), stereo: await one(d.stereo) };
          }
          input = msg.segment.hasInput ? createChunkInput() : null;
          renderer = MixEngine.createMixRenderer({
            state: msg.state,
            sources,
            sampleRate: msg.sampleRate,
            rackStart: msg.rackStart,
            segment: { stripId: msg.segment.stripId, fromSlot: msg.segment.fromSlot, toSlot: msg.segment.toSlot, input }
          });
          renderer.seek(0);
          return { ok: true };
        }
        if (msg.type === "render") {
          if (!renderer) throw new Error("The segment was not initialised.");
          if (input) {
            if (!msg.input) throw new Error("This segment needs the previous segment's audio.");
            input.push(msg.input.left, msg.input.right);
          }
          const ranges = renderer.sourceRangesFor(chunkFrames);
          for (const r of ranges) await r.audio.ensure(r.sf0, r.sf1);
          const left = new Float64Array(chunkFrames);
          const right = new Float64Array(chunkFrames);
          renderer.renderRaw(left, right, 0, chunkFrames);
          return { left, right };
        }
        throw new Error(`Unknown segment message: ${msg.type}`);
      }
    };
  }

  /** How a worker opens a source channel: a file (File / Blob / LazyBridgeFile) read page by page. */
  async function openFileSource(file, sampleRate) {
    const pcm = await PagedPcmModule.PagedPcm.open(file, { sampleRate });
    if (!pcm) throw new Error(`"${(file && file.name) || "source"}" cannot be read page by page.`);
    return pcm;
  }

  // ---------------------------------------------------------------------------------------------------
  // The page side
  // ---------------------------------------------------------------------------------------------------

  /** The chunks a track's last segment produces, in order, with each segment AHEAD chunks in flight at most. */
  function createPipeline(stages, transferOf) {
    const lanes = stages.map(() => Promise.resolve());
    const results = [];
    let launched = 0;
    let taken = 0;
    function launch() {
      let p = lanes[0] = lanes[0].then(() => stages[0].call({ type: "render" }));
      for (let k = 1; k < stages.length; k += 1) {
        const prev = p;
        const stage = stages[k];
        p = lanes[k] = Promise.all([lanes[k], prev]).then(([, out]) => stage.call({ type: "render", input: out }, transferOf(out)));
      }
      p.catch(() => { }); // surfaced by next()
      results.push(p);
      launched += 1;
    }
    return {
      async next() {
        while (launched < taken + AHEAD) launch();
        const p = results.shift();
        taken += 1;
        return p;
      }
    };
  }

  /** The mix's view of a remote track: the blocks of its last segment, filled ahead by prepare(). */
  function createRemoteProvider() {
    const chunks = [];
    let firstFrame = 0;
    let haveTo = 0;
    const p = {
      provider: true,
      pipeline: null,
      async fillTo(end) {
        while (haveTo < end) {
          const out = await p.pipeline.next();
          chunks.push(out);
          haveTo += out.left.length;
        }
      },
      read(pos, n, L, R) {
        while (chunks.length && pos >= firstFrame + chunks[0].left.length) {
          firstFrame += chunks[0].left.length;
          chunks.shift();
        }
        const c = chunks[0];
        if (!c || pos < firstFrame || pos + n > firstFrame + c.left.length) {
          throw new Error(`Parallel mix: frames ${pos}..${pos + n} of a worker track were not ready.`);
        }
        L.set(c.left.subarray(pos - firstFrame, pos - firstFrame + n));
        R.set(c.right.subarray(pos - firstFrame, pos - firstFrame + n));
      }
    };
    return p;
  }

  /**
   * A renderer like MixEngine.createMixRenderer's, for MasterStream.renderMaster: call prepare(frames) before
   * each renderInto(frames). options: { state, sources, sampleRate, frozen, prefix, plan, startStage(initMsg)
   * -> Promise<{ call(msg, transfer) -> Promise<reply>, terminate() }>, chunkFrames }.
   */
  function createParallelRenderer(options) {
    const o = options || {};
    const sr = Number(o.sampleRate) || 48000;
    const chunkFrames = Number(o.chunkFrames) || CHUNK_FRAMES;
    const plan = o.plan;
    const stagesAll = [];
    const providers = [];
    const remote = {};
    const transferOf = (out) => (out && out.left && out.left.buffer ? [out.left.buffer, out.right.buffer] : []);
    let ready = null;

    plan.tracks.forEach((t) => {
      const provider = createRemoteProvider();
      providers.push({ t, provider });
      remote[t.stripId] = { fromSlot: t.segments[t.segments.length - 1].toSlot, provider };
    });
    const main = MixEngine.createMixRenderer({ state: o.state, sources: o.sources, sampleRate: sr, frozen: o.frozen, prefix: o.prefix, remote });

    function start() {
      if (ready) return ready;
      ready = (async () => {
        const rackStart = main.rackStart;
        for (const { t, provider } of providers) {
          const stages = [];
          for (let k = 0; k < t.segments.length; k += 1) {
            const seg = t.segments[k];
            const stage = await o.startStage({
              type: "init",
              state: o.state,
              sampleRate: sr,
              chunkFrames,
              rackStart,
              segment: { stripId: t.stripId, fromSlot: seg.fromSlot, toSlot: seg.toSlot, hasInput: k > 0 },
              sources: k === 0 ? t.files : {}
            });
            stages.push(stage);
            stagesAll.push(stage);
          }
          provider.pipeline = createPipeline(stages, transferOf);
        }
      })();
      return ready;
    }

    return {
      sampleRate: sr,
      blockSize: main.blockSize,
      parallel: { workers: plan.workers, tracks: plan.tracks.map((t) => ({ stripId: t.stripId, segments: t.segments.length })) },
      seek(frame) {
        if (Math.round(Number(frame) || 0) !== 0) throw new Error("The parallel mix renders from the start.");
        main.seek(0);
      },
      async prepare(frames) {
        await start();
        const end = main.engineEndFor(frames);
        await Promise.all(providers.map(({ provider }) => provider.fillTo(end)));
      },
      renderInto(dstL, dstR, offset, frames) { main.renderInto(dstL, dstR, offset, frames); },
      engineEndFor: (frames) => main.engineEndFor(frames),
      stripLag: (id) => main.stripLag(id),
      get enginePosition() { return main.enginePosition; },
      get latency() { return main.latency; },
      get totalFrames() { return main.totalFrames; },
      get unrendered() { return main.unrendered; },
      dispose() {
        stagesAll.splice(0).forEach((s) => { try { s.terminate(); } catch (_) { } });
      }
    };
  }

  return {
    CHUNK_FRAMES,
    COST,
    slotCost,
    planParallel,
    createSegmentServer,
    openFileSource,
    createParallelRenderer,
    createChunkInput
  };
});
