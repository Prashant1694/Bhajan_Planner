/**
 * The DAW's export, streamed. The mix is rendered in pieces, twice: once to measure its loudness and once to
 * produce the file. A two- or three-hour session therefore never has to fit in memory as one buffer (the
 * whole-buffer path held the mix plus several full-length copies of it: gigabytes for a long session).
 *
 * Same chain and same numbers as the whole-buffer path in live-stream-daw-ui.js, sample for sample:
 *   mix -> gain to the loudness target (LiveStreamDsp.normalizeToTargetLufs's rules) -> true-peak limiter
 *       -> [44.1 kHz: sinc conversion -> true-peak limiter again] -> loudness report -> sink (encoder / file)
 * The limiter's final trim (when its result is still over the ceiling, which is rare) needs the whole
 * programme's true peak, so that run is repeated with the trim; a sink is told to abort() the discarded run.
 *
 * DOM-free; tested against the whole-buffer functions in tests/studioMasterStream.test.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./live-stream-dsp"), require("./live-stream-wav-utils"));
  } else {
    root.LiveStreamMasterStream = factory(root.LiveStreamDsp, root.LiveStreamWavUtils);
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function (Dsp, WavUtils) {
  "use strict";

  const dbToGain = (db) => Math.pow(10, db / 20); // as LiveStreamDsp's

  /**
   * options:
   *   makeRenderer()    a fresh mix renderer (LiveStreamMixEngine.createMixRenderer); it is seek(0)-ed here.
   *                     One with prepare(frames) (the parallel mix) is awaited before each piece, and
   *                     dispose() is called when its pass is over.
   *   totalFrames       frames to render at sampleRate (the timeline plus effect tails)
   *   sampleRate        the mix rate (48000)
   *   targetLufs        a number, or null for "ceiling only" (no loudness gain)
   *   ceilingDb (-1), protectDynamics (true), maxAllowedGrDb (6)
   *   outSampleRate     another rate (44100) is converted and limited again, as the whole-buffer path does
   *   openSink()        -> { write(left, right) [may be async; must copy what it keeps], close(), abort() }
   *   openCache()       optional -> { write(left, right), finish() -> { read(startFrame, frames) -> {left, right} },
   *                     dispose() } | null: pass 1 keeps the mix there (a file on the SSD), so pass 2 reads it
   *                     back instead of rendering it again (the render is the slow part)
   *   chunkFrames (4 s), onProgress(phase "measure" | "render", 0..1), yieldFn()
   * Returns { preStats, finalMetrics, gainDb, normMeta, outSampleRate, outFrames, sinkResult, renders }.
   */
  async function renderMaster(options) {
    const o = options || {};
    const sr = Number(o.sampleRate) || 48000;
    const N = Math.max(0, Math.round(Number(o.totalFrames) || 0));
    const CH = Math.max(256, Math.round(Number(o.chunkFrames) || sr * 4));
    const yieldFn = o.yieldFn || (() => new Promise((resolve) => setTimeout(resolve, 0)));
    const progress = (phase, frac) => {
      if (typeof o.onProgress === "function") o.onProgress(phase, Math.min(1, frac));
    };
    const ceilingDb = o.ceilingDb != null ? Number(o.ceilingDb) : -1.0;
    const targetLufs = o.targetLufs == null ? null : Number(o.targetLufs);
    const outRate = Number(o.outSampleRate) || sr;
    const needSrc = outRate !== sr;
    const bufL = new Float32Array(CH);
    const bufR = new Float32Array(CH);
    let renders = 0;

    // ---- pass 1: the programme's loudness (only needed for a loudness target)
    let preStats = null;
    let cache = null;
    let replay = null;
    try {
    if (targetLufs != null) {
      const r = o.makeRenderer();
      renders += 1;
      try {
        r.seek(0);
        cache = typeof o.openCache === "function" ? await o.openCache() : null;
        const meter = Dsp.createLoudnessMeter(sr);
        for (let done = 0; done < N; done += CH) {
          const n = Math.min(CH, N - done);
          if (r.prepare) await r.prepare(n);
          r.renderInto(bufL, bufR, 0, n);
          meter.push(bufL.subarray(0, n), bufR.subarray(0, n));
          if (cache) await cache.write(bufL.subarray(0, n), bufR.subarray(0, n));
          progress("measure", (done + n) / N);
          await yieldFn();
        }
        preStats = meter.result();
        if (cache) replay = await cache.finish();
      } finally {
        if (r.dispose) r.dispose();
      }
    }

    // ---- the gain (normalizeToTargetLufs's rules; a silent mix is left alone, and not limited)
    let gainDb = 0;
    let applyGain = false;
    let limitFirst = true;
    let safety = null;
    if (targetLufs != null) {
      if (!Number.isFinite(preStats.integratedLufs)) {
        limitFirst = false;
      } else {
        safety = Dsp.evaluateNormalizationSafety(preStats, { targetLufs, ceilingDb, maxAllowedGrDb: o.maxAllowedGrDb ?? 6.0 });
        gainDb = o.protectDynamics !== false ? safety.safeGainDb : safety.requestedGainDb;
        applyGain = true;
      }
    }
    const linearGain = dbToGain(gainDb);

    // ---- pass 2 (and a repeat in the rare case a limiter's result is over the ceiling)
    let trim1 = 1;
    let trim2 = 1;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const r = replay ? null : o.makeRenderer();
      if (r) {
        renders += 1;
        r.seek(0);
      }
      const lim1 = limitFirst ? Dsp.createTruePeakLimiter({ ceilingDb, lookaheadMs: 2.5, releaseMs: 80, sampleRate: sr, totalFrames: N, trim: trim1 }) : null;
      const post1 = Dsp.createLoudnessMeter(sr);
      const srcL = needSrc ? WavUtils.createSincResampler(sr, outRate, N) : null;
      const srcR = needSrc ? WavUtils.createSincResampler(sr, outRate, N) : null;
      const outFrames = needSrc ? srcL.outFrames : N;
      const lim2 = needSrc ? Dsp.createTruePeakLimiter({ ceilingDb, lookaheadMs: 2.5, releaseMs: 80, sampleRate: outRate, totalFrames: outFrames, trim: trim2 }) : null;
      // Without a rate conversion the file is exactly the first limiter's output: one meter serves both.
      const fin = needSrc ? Dsp.createLoudnessMeter(outRate) : null;
      const sink = await o.openSink();
      try {
        const toSink = async (L, R) => {
          if (!L.length) return;
          if (fin) fin.push(L, R);
          await sink.write(L, R);
        };
        const afterFirst = async (L, R) => {
          if (!L.length) return;
          post1.push(L, R);
          if (!needSrc) {
            await toSink(L, R);
            return;
          }
          const x = lim2.push(srcL.push(L), srcR.push(R));
          await toSink(x.left, x.right);
        };
        for (let done = 0; done < N; done += CH) {
          const n = Math.min(CH, N - done);
          if (r) {
            if (r.prepare) await r.prepare(n);
            r.renderInto(bufL, bufR, 0, n);
          } else {
            const piece = await replay.read(done, n);
            bufL.set(piece.left);
            bufR.set(piece.right);
          }
          const L = bufL.subarray(0, n);
          const R = bufR.subarray(0, n);
          if (applyGain) {
            for (let i = 0; i < n; i += 1) {
              L[i] *= linearGain;
              R[i] *= linearGain;
            }
          }
          if (lim1) {
            const x = lim1.push(L, R);
            await afterFirst(x.left, x.right);
          } else {
            await afterFirst(L.slice(), R.slice());
          }
          progress("render", (done + n) / N);
          await yieldFn();
        }
        if (lim1) {
          const x = lim1.finish();
          await afterFirst(x.left, x.right);
        }
        if (needSrc) {
          const x1 = lim2.push(srcL.finish(), srcR.finish());
          await toSink(x1.left, x1.right);
          const x2 = lim2.finish();
          await toSink(x2.left, x2.right);
        }
      } catch (err) {
        if (sink.abort) await sink.abort();
        throw err;
      } finally {
        if (r && r.dispose) r.dispose();
      }

      const p1 = post1.result();
      const final = fin ? fin.result() : p1;
      if (lim1 && trim1 === 1 && Number.isFinite(p1.truePeakDb) && p1.truePeakDb > ceilingDb) {
        trim1 = dbToGain(ceilingDb - 0.02 - p1.truePeakDb);
        if (sink.abort) await sink.abort();
        continue;
      }
      if (lim2 && trim2 === 1 && Number.isFinite(final.truePeakDb) && final.truePeakDb > ceilingDb) {
        trim2 = dbToGain(ceilingDb - 0.02 - final.truePeakDb);
        if (sink.abort) await sink.abort();
        continue;
      }
      const sinkResult = await sink.close();
      const st1 = lim1 ? lim1.stats() : { limiterEngaged: false, maxGrDb: 0 };
      let normMeta;
      if (targetLufs == null) {
        normMeta = { gainCapped: false, excessiveLimitingWarning: false, safetyAdvisory: "", limiterEngaged: st1.limiterEngaged, maxGrDb: st1.maxGrDb };
      } else if (!limitFirst) {
        normMeta = { gainDb: 0, requestedGainDb: 0, gainCapped: false, safetyAdvisory: "Silent input; no gain applied.", limiterEngaged: false, maxGrDb: 0, excessiveLimitingWarning: false, inputLufs: -Infinity, outputLufs: -Infinity, preLoudnessReport: preStats, loudnessReport: preStats };
      } else {
        normMeta = {
          gainDb,
          requestedGainDb: safety.requestedGainDb,
          gainCapped: Boolean(o.protectDynamics !== false && safety.gainCapped),
          safetyAdvisory: safety.advisory,
          inputLufs: preStats.integratedLufs,
          outputLufs: p1.integratedLufs,
          peakDb: p1.samplePeakDb,
          truePeakDb: p1.truePeakDb,
          limiterEngaged: st1.limiterEngaged,
          maxGrDb: st1.maxGrDb,
          excessiveLimitingWarning: st1.maxGrDb > 6.0,
          preLoudnessReport: preStats,
          loudnessReport: p1
        };
      }
      return { preStats, finalMetrics: final, gainDb, normMeta, outSampleRate: outRate, outFrames, sinkResult, renders, cached: Boolean(replay) };
    }
    throw new Error("The master could not be brought under its true-peak ceiling.");
    } finally {
      if (cache && typeof cache.dispose === "function") await cache.dispose();
    }
  }

  /**
   * The same chain over a mix that is already in memory (the whole-buffer path's steps, in order), for tests
   * and for comparing the two: { left, right, finalMetrics, gainDb, normMeta }.
   */
  function renderMasterWhole(left, right, options) {
    const o = options || {};
    const sr = Number(o.sampleRate) || 48000;
    const ceilingDb = o.ceilingDb != null ? Number(o.ceilingDb) : -1.0;
    let chL = left;
    let chR = right;
    let normMeta = { gainCapped: false, excessiveLimitingWarning: false, safetyAdvisory: "" };
    let gainDb = 0;
    if (o.targetLufs != null) {
      const norm = Dsp.normalizeToTargetLufs(chL, chR, { targetLufs: o.targetLufs, ceilingDb, sampleRate: sr, protectDynamics: o.protectDynamics });
      gainDb = norm.gainDb || 0;
      normMeta = norm;
    } else {
      const lim = Dsp.applyTruePeakLimiterOffline(chL, chR, { ceilingDb, lookaheadMs: 2.5, releaseMs: 80, sampleRate: sr });
      chL.set(lim.left);
      if (lim.right) chR.set(lim.right);
    }
    let outRate = sr;
    const want = Number(o.outSampleRate) || sr;
    if (want !== sr) {
      const res = WavUtils.resampleStereoSinc(chL, chR, sr, want);
      chL = res.left;
      chR = res.right || res.left;
      outRate = res.sampleRate;
      const reLim = Dsp.applyTruePeakLimiterOffline(chL, chR, { ceilingDb, lookaheadMs: 2.5, releaseMs: 80, sampleRate: outRate });
      chL.set(reLim.left);
      if (reLim.right) chR.set(reLim.right);
    }
    return { left: chL, right: chR, finalMetrics: Dsp.analyzeLoudnessFull(chL, chR, outRate), gainDb, normMeta, outSampleRate: outRate };
  }

  return { renderMaster, renderMasterWhole };
});
