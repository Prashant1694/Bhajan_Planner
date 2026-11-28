/**
 * Audio editor tools: whole-clip (or selected-range) operations the DAW's sample editor offers.
 *
 * Every tool takes `channels` (an array of one or two Float32Array) and returns new arrays; the input is
 * never modified, and nothing here touches files. The raw stems on disk stay as recorded: an edited result
 * is a new piece of audio that the project points at instead.
 *
 *   gain, invert, reverse, removeDc, fade, normalizePeak, normalizeLoudness
 *   declick                 repairs clicks and pops (impulses the surrounding audio cannot explain)
 *   noiseProfile / reduceNoise   spectral noise reduction (hiss, hum, fans) from a noise print or automatic
 *   timeStretch / pitchShift     WSOLA time-stretch; pitch = stretch + high-quality resample
 *   findZeroCrossing / snapRangeToZeroCrossings   click-free cut points
 *   detectSilences / trimSilence  the gaps between bhajans
 *   applyToRange            run any of the above on a selection, blended in at its edges
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./live-stream-dsp"), require("./live-stream-fx-core"), require("./live-stream-wav-utils"));
  } else {
    root.LiveStreamAudioEditor = factory(root.LiveStreamDsp, root.LiveStreamFxCore, root.LiveStreamWavUtils);
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function (Dsp, FxCore, WavUtils) {
  "use strict";

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const dbToLin = (db) => Math.pow(10, db / 20);
  const map = (channels, fn) => channels.map((ch, index) => (ch ? fn(ch, index) : ch));
  const copy = (channels) => map(channels, (ch) => new Float32Array(ch));

  // ---- simple tools ------------------------------------------------------------------------------------

  function gain(channels, db) {
    const g = dbToLin(Number(db) || 0);
    return map(channels, (ch) => { const o = new Float32Array(ch.length); for (let i = 0; i < ch.length; i += 1) o[i] = ch[i] * g; return o; });
  }
  function invert(channels) {
    return map(channels, (ch) => { const o = new Float32Array(ch.length); for (let i = 0; i < ch.length; i += 1) o[i] = -ch[i]; return o; });
  }
  function reverse(channels) {
    return map(channels, (ch) => { const o = new Float32Array(ch); o.reverse(); return o; });
  }
  function removeDc(channels) {
    return map(channels, (ch) => {
      let sum = 0;
      for (let i = 0; i < ch.length; i += 1) sum += ch[i];
      const dc = ch.length ? sum / ch.length : 0;
      const o = new Float32Array(ch.length);
      for (let i = 0; i < ch.length; i += 1) o[i] = ch[i] - dc;
      return o;
    });
  }
  function crop(channels, startFrame, endFrame) {
    return map(channels, (ch) => ch.slice(clamp(Math.round(startFrame), 0, ch.length), clamp(Math.round(endFrame), 0, ch.length)));
  }
  function peakOf(channels) {
    let pk = 0;
    channels.forEach((ch) => { if (!ch) return; for (let i = 0; i < ch.length; i += 1) { const a = ch[i] < 0 ? -ch[i] : ch[i]; if (a > pk) pk = a; } });
    return pk;
  }

  const FADE_SHAPES = {
    linear: (x) => x,
    equalPower: (x) => Math.sin((x * Math.PI) / 2),
    sCurve: (x) => x * x * (3 - 2 * x),
    exponential: (x) => x * x,
    logarithmic: (x) => 1 - (1 - x) * (1 - x)
  };

  /** Fade in over the first `inFrames` and/or out over the last `outFrames`. */
  function fade(channels, options) {
    const o = options || {};
    const shape = FADE_SHAPES[o.shape] || FADE_SHAPES.linear;
    return map(channels, (ch) => {
      const out = new Float32Array(ch);
      const fi = clamp(Math.round(Number(o.inFrames) || 0), 0, ch.length);
      const fo = clamp(Math.round(Number(o.outFrames) || 0), 0, ch.length);
      for (let i = 0; i < fi; i += 1) out[i] *= shape(i / fi);
      for (let i = 0; i < fo; i += 1) out[ch.length - 1 - i] *= shape(i / fo);
      return out;
    });
  }

  function normalizePeak(channels, targetDb) {
    const pk = peakOf(channels);
    if (pk < 1e-9) return { channels: copy(channels), gainDb: 0 };
    const gainDb = (Number.isFinite(Number(targetDb)) ? Number(targetDb) : -1) - 20 * Math.log10(pk);
    return { channels: gain(channels, gainDb), gainDb };
  }

  /** Gain so the integrated loudness (BS.1770) hits `targetLufs`; never pushes the peak above `ceilingDb`. */
  function normalizeLoudness(channels, options) {
    const o = options || {};
    const sr = Number(o.sampleRate) || 48000;
    const stats = Dsp.analyzeLoudnessFull(channels[0], channels[1] || null, sr);
    if (!Number.isFinite(stats.integratedLufs)) return { channels: copy(channels), gainDb: 0, measuredLufs: stats.integratedLufs, limitedByPeak: false };
    let gainDb = (Number.isFinite(Number(o.targetLufs)) ? Number(o.targetLufs) : -16) - stats.integratedLufs;
    const headroomDb = (Number.isFinite(Number(o.ceilingDb)) ? Number(o.ceilingDb) : -1) - 20 * Math.log10(Math.max(1e-9, peakOf(channels)));
    const limitedByPeak = gainDb > headroomDb;
    if (limitedByPeak) gainDb = headroomDb;
    return { channels: gain(channels, gainDb), gainDb, measuredLufs: stats.integratedLufs, limitedByPeak };
  }

  // ---- declick -----------------------------------------------------------------------------------------

  /**
   * Finds samples the audio around them cannot explain (a click is a jump in the second difference far
   * above its local level) and redraws them from their neighbours. Everything else is left bit-identical.
   * `sensitivity` 1..10 (default 5): higher catches smaller clicks. Returns { channels, repaired }.
   */
  function declick(channels, options) {
    const o = options || {};
    const k = 26 - clamp(Number(o.sensitivity) || 5, 1, 10) * 2;   // threshold over the local level: 24x .. 6x
    const maxLen = Math.max(4, Math.round(Number(o.maxClickFrames) || 96));
    let repaired = 0;
    const out = map(channels, (ch) => {
      const n = ch.length;
      const y = new Float32Array(ch);
      if (n < 64) return y;
      const d = new Float32Array(n);
      for (let i = 2; i < n; i += 1) d[i] = Math.abs(ch[i] - 2 * ch[i - 1] + ch[i - 2]);
      const win = 1024;
      const flagged = new Uint8Array(n);
      for (let start = 0; start < n; start += win) {
        const end = Math.min(n, start + win);
        // local level = median of the block (robust against the clicks themselves)
        const block = Array.from(d.subarray(start, end)).sort((a, b) => a - b);
        const med = block[block.length >> 1];
        const limit = Math.max(1e-4, med * k);
        for (let i = start; i < end; i += 1) if (d[i] > limit) flagged[i] = 1;
      }
      let i = 2;
      while (i < n) {
        if (!flagged[i]) { i += 1; continue; }
        let a = i;
        let b = i;
        while (b + 1 < n && (flagged[b + 1] || flagged[Math.min(n - 1, b + 2)] || flagged[Math.min(n - 1, b + 3)])) b += 1;
        a = Math.max(2, a - 2);
        b = Math.min(n - 3, b + 1);
        if (b - a + 1 <= maxLen && a >= 2 && b < n - 2) {
          // cubic Hermite across the gap, slopes taken from the clean samples either side
          const x0 = a - 1;
          const x1 = b + 1;
          const p0 = y[x0];
          const p1 = ch[x1];
          const span = x1 - x0;
          const m0 = (y[x0] - y[x0 - 1]) * span;
          const m1 = (ch[Math.min(n - 1, x1 + 1)] - ch[x1]) * span;
          for (let j = a; j <= b; j += 1) {
            const t = (j - x0) / span;
            const t2 = t * t;
            const t3 = t2 * t;
            y[j] = (2 * t3 - 3 * t2 + 1) * p0 + (t3 - 2 * t2 + t) * m0 + (-2 * t3 + 3 * t2) * p1 + (t3 - t2) * m1;
          }
          repaired += 1;
        }
        i = b + 2;
      }
      return y;
    });
    return { channels: out, repaired };
  }

  // ---- spectral noise reduction ------------------------------------------------------------------------

  const NR_SIZE = 2048;
  const NR_HOP = NR_SIZE / 4;
  let hann = null;
  function hannWindow() {
    if (!hann) {
      hann = new Float64Array(NR_SIZE);
      for (let i = 0; i < NR_SIZE; i += 1) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / NR_SIZE);
    }
    return hann;
  }

  function framePowers(ch, onFrame) {
    const fft = FxCore.getFft(NR_SIZE);
    const w = hannWindow();
    const re = new Float64Array(NR_SIZE);
    const im = new Float64Array(NR_SIZE);
    for (let start = -NR_SIZE + NR_HOP; start < ch.length; start += NR_HOP) {
      for (let i = 0; i < NR_SIZE; i += 1) {
        const idx = start + i;
        re[i] = idx >= 0 && idx < ch.length ? ch[idx] * w[i] : 0;
        im[i] = 0;
      }
      fft.forward(re, im);
      onFrame(start, re, im, fft);
    }
  }

  /**
   * The noise print: average power per frequency bin. From `range` ([startFrame, endFrame] of noise only),
   * or, without one, from the quietest tenth of the recording.
   */
  function noiseProfile(channels, options) {
    const o = options || {};
    const bins = NR_SIZE / 2 + 1;
    const profile = new Float64Array(bins);
    let used = 0;
    channels.forEach((full) => {
      if (!full) return;
      const ch = o.range ? full.subarray(clamp(Math.round(o.range[0]), 0, full.length), clamp(Math.round(o.range[1]), 0, full.length)) : full;
      const frames = [];
      framePowers(ch, (start, re, im) => {
        const p = new Float64Array(bins);
        let total = 0;
        for (let b = 0; b < bins; b += 1) { p[b] = re[b] * re[b] + im[b] * im[b]; total += p[b]; }
        frames.push({ p, total });
      });
      let pick = frames;
      if (!o.range) {
        const sorted = frames.filter((f) => f.total > 1e-12).sort((a, b) => a.total - b.total);
        pick = sorted.slice(0, Math.max(1, Math.round(sorted.length * 0.1)));
      }
      pick.forEach((f) => { for (let b = 0; b < bins; b += 1) profile[b] += f.p[b]; used += 1; });
    });
    if (used) for (let b = 0; b < bins; b += 1) profile[b] /= used;
    return profile;
  }

  /**
   * Turns down, bin by bin, whatever is not clearly above the noise print.
   *   reductionDb  how far noise is turned down (default 12; more than ~18 starts to sound processed)
   *   sensitivity  how far above the print a sound must be to count as signal (1..4, default 2)
   *   profile      a print from noiseProfile(); or `profileRange`; or neither for automatic
   */
  function reduceNoise(channels, options) {
    const o = options || {};
    const floor = dbToLin(-Math.abs(Number.isFinite(Number(o.reductionDb)) ? Number(o.reductionDb) : 12));
    const beta = clamp(Number(o.sensitivity) || 2, 0.5, 6);
    const profile = o.profile || noiseProfile(channels, { range: o.profileRange });
    const bins = NR_SIZE / 2 + 1;
    const w = hannWindow();
    const out = map(channels, (ch) => {
      const acc = new Float64Array(ch.length);
      const norm = new Float64Array(ch.length);
      const held = new Float64Array(bins).fill(floor);
      const g = new Float64Array(bins);
      const pow = new Float64Array(bins);
      const smooth = new Float64Array(bins);
      let first = true;
      framePowers(ch, (start, re, im, fft) => {
        for (let b = 0; b < bins; b += 1) pow[b] = re[b] * re[b] + im[b] * im[b];
        for (let b = 0; b < bins; b += 1) {
          // Noise power jumps around from frame to frame and bin to bin; judging a smoothed estimate keeps
          // random peaks of the noise from being let through (the "twinkling" residue). A clear transient
          // (far above the print) is still let through at once.
          const lo = b > 1 ? b - 2 : 0;
          const hi = b < bins - 2 ? b + 2 : bins - 1;
          let across = 0;
          for (let j = lo; j <= hi; j += 1) across += pow[j];
          across /= hi - lo + 1;
          smooth[b] = first ? across : 0.6 * smooth[b] + 0.4 * across;
          const noise = beta * profile[b];
          const p = pow[b] > 8 * noise ? pow[b] : Math.min(pow[b] > smooth[b] ? pow[b] : smooth[b], smooth[b] * 1.5);
          const keep = p > 1e-20 ? 1 - noise / p : 0;      // power spectral subtraction
          let gb = keep > 0 ? Math.sqrt(keep) : 0;
          if (gb < floor) gb = floor;
          // open at once, close slowly: tails are not chopped
          held[b] = gb > held[b] ? gb : Math.max(gb, held[b] * 0.7);
          g[b] = held[b];
        }
        first = false;
        for (let b = 0; b < bins; b += 1) {
          const lo = b > 0 ? g[b - 1] : g[b];
          const hi = b < bins - 1 ? g[b + 1] : g[b];
          const gs = (lo + 2 * g[b] + hi) * 0.25;
          re[b] *= gs;
          im[b] *= gs;
          if (b > 0 && b < bins - 1) { re[NR_SIZE - b] *= gs; im[NR_SIZE - b] *= gs; }
        }
        fft.inverse(re, im);
        for (let i = 0; i < NR_SIZE; i += 1) {
          const idx = start + i;
          if (idx < 0 || idx >= ch.length) continue;
          acc[idx] += re[i] * w[i];
          norm[idx] += w[i] * w[i];
        }
      });
      const y = new Float32Array(ch.length);
      for (let i = 0; i < ch.length; i += 1) y[i] = norm[i] > 1e-9 ? acc[i] / norm[i] : ch[i];
      return y;
    });
    return { channels: out, profile };
  }

  // ---- time-stretch and pitch --------------------------------------------------------------------------

  /**
   * Changes the length without changing the pitch (WSOLA: overlapping grains, each placed where it lines up
   * best with the one before). `ratio` 2 = twice as long, 0.5 = half. Good on voice and solo instruments;
   * keep it within about 0.75 .. 1.5 for full mixes.
   */
  function timeStretch(channels, ratio, options) {
    const o = options || {};
    const sr = Number(o.sampleRate) || 48000;
    const r = clamp(Number(ratio) || 1, 0.25, 4);
    const n = channels[0].length;
    if (Math.abs(r - 1) < 1e-6 || n === 0) return copy(channels);
    const half = Math.max(64, Math.round(sr * 0.02));
    const win = half * 2;
    const search = Math.round(sr * 0.012);
    const outLen = Math.round(n * r);
    const w = new Float64Array(win);
    for (let i = 0; i < win; i += 1) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / win);
    const ref = new Float32Array(n);
    const count = channels.filter(Boolean).length;
    channels.forEach((ch) => { if (ch) for (let i = 0; i < n; i += 1) ref[i] += ch[i] / count; });
    const at = (i) => (i >= 0 && i < n ? ref[i] : 0);
    const score = (cand, want, step) => {
      let dot = 0;
      let energy = 1e-9;
      for (let i = 0; i < half; i += step) {
        const a = at(cand + i);
        dot += a * at(want + i);
        energy += a * a;
      }
      return dot / Math.sqrt(energy);
    };
    const outs = channels.map((ch) => (ch ? new Float64Array(outLen + win) : null));
    let prev = 0;
    for (let k = 0; k * half < outLen; k += 1) {
      const target = Math.round((k * half) / r);
      let start = target;
      if (k > 0) {
        const want = prev + half;   // where the previous grain would naturally continue
        let best = -Infinity;
        for (let c = target - search; c <= target + search; c += 4) {
          const s = score(c, want, 4);
          if (s > best) { best = s; start = c; }
        }
        const coarse = start;
        best = -Infinity;
        for (let c = coarse - 4; c <= coarse + 4; c += 1) {
          const s = score(c, want, 1);
          if (s > best) { best = s; start = c; }
        }
      }
      for (let c = 0; c < channels.length; c += 1) {
        const ch = channels[c];
        if (!ch) continue;
        const dst = outs[c];
        const base = k * half;
        for (let i = 0; i < win; i += 1) {
          const idx = start + i;
          if (idx >= 0 && idx < n) dst[base + i] += ch[idx] * w[i];
        }
      }
      prev = start;
    }
    return outs.map((dst) => {
      if (!dst) return dst;
      const y = new Float32Array(outLen);
      // the first half-grain has no partner to overlap with: undo its window
      for (let i = 0; i < outLen; i += 1) y[i] = i < half && w[i] > 0.05 ? dst[i] / w[i] : dst[i];
      return y;
    });
  }

  /** Changes the pitch by `semitones` without changing the length. */
  function pitchShift(channels, semitones, options) {
    const o = options || {};
    const sr = Number(o.sampleRate) || 48000;
    const st = clamp(Number(semitones) || 0, -24, 24);
    if (Math.abs(st) < 1e-6) return copy(channels);
    const factor = Math.pow(2, st / 12);
    const n = channels[0].length;
    const stretched = timeStretch(channels, factor, { sampleRate: sr });
    return stretched.map((ch) => {
      if (!ch) return ch;
      const res = WavUtils.resampleFloat32Sinc(ch, sr * factor, sr);
      const y = new Float32Array(n);
      y.set(res.subarray(0, Math.min(n, res.length)));
      return y;
    });
  }

  // ---- cut points and silence --------------------------------------------------------------------------

  /** Nearest frame to `frame` where the wave crosses zero (within `maxSearch` frames; default 10 ms at 48 kHz). */
  function findZeroCrossing(channel, frame, options) {
    const o = options || {};
    const n = channel.length;
    const f = clamp(Math.round(frame), 1, Math.max(1, n - 1));
    const reach = Math.max(1, Math.round(Number(o.maxSearch) || 480));
    const crosses = (i) => i > 0 && i < n && ((channel[i - 1] <= 0 && channel[i] > 0) || (channel[i - 1] >= 0 && channel[i] < 0) || channel[i] === 0);
    // of the two samples either side of a crossing, cut at the one nearer zero
    const pick = (i) => (Math.abs(channel[i - 1]) < Math.abs(channel[i]) ? i - 1 : i);
    for (let d = 0; d <= reach; d += 1) {
      if (o.direction !== "backward" && crosses(f + d)) return pick(f + d);
      if (o.direction !== "forward" && crosses(f - d)) return pick(f - d);
    }
    return f;
  }

  function snapRangeToZeroCrossings(channels, startFrame, endFrame, options) {
    const ref = channels[0];
    return [findZeroCrossing(ref, startFrame, options), findZeroCrossing(ref, endFrame, options)];
  }

  /**
   * Stretches quieter than `thresholdDb` (default -50 dBFS, 50 ms RMS) lasting at least `minSilenceSec`
   * (default 1.5 s): [{ startFrame, endFrame }]. The gaps between bhajans, for splitting a session.
   */
  function detectSilences(channels, options) {
    const o = options || {};
    const sr = Number(o.sampleRate) || 48000;
    const limit = Math.pow(dbToLin(Number.isFinite(Number(o.thresholdDb)) ? Number(o.thresholdDb) : -50), 2);
    const minFrames = Math.round((Number.isFinite(Number(o.minSilenceSec)) ? Number(o.minSilenceSec) : 1.5) * sr);
    const hop = Math.max(1, Math.round(sr * 0.05));
    const n = channels[0].length;
    const active = channels.filter(Boolean);
    const out = [];
    let runStart = -1;
    for (let start = 0; start < n; start += hop) {
      const end = Math.min(n, start + hop);
      let sum = 0;
      active.forEach((ch) => { for (let i = start; i < end; i += 1) sum += ch[i] * ch[i]; });
      const quiet = sum / ((end - start) * active.length) < limit;
      if (quiet && runStart < 0) runStart = start;
      if ((!quiet || end === n) && runStart >= 0) {
        const runEnd = quiet ? end : start;
        if (runEnd - runStart >= minFrames) out.push({ startFrame: runStart, endFrame: runEnd });
        runStart = -1;
      }
    }
    return out;
  }

  /** Removes silence at both ends, keeping `padSec` (default 0.25 s) of room. Returns { channels, startFrame, endFrame }. */
  function trimSilence(channels, options) {
    const o = options || {};
    const sr = Number(o.sampleRate) || 48000;
    const n = channels[0].length;
    const pad = Math.round((Number.isFinite(Number(o.padSec)) ? Number(o.padSec) : 0.25) * sr);
    const gaps = detectSilences(channels, Object.assign({}, o, { minSilenceSec: 0.05 }));
    let start = 0;
    let end = n;
    gaps.forEach((g) => {
      if (g.startFrame === 0) start = g.endFrame;
      if (g.endFrame === n) end = g.startFrame;
    });
    if (start >= end) return { channels: copy(channels), startFrame: 0, endFrame: n };
    start = Math.max(0, start - pad);
    end = Math.min(n, end + pad);
    return { channels: crop(channels, start, end), startFrame: start, endFrame: end };
  }

  /**
   * Runs `tool(selection) -> channels` on [startFrame, endFrame) only and puts the result back, crossfaded
   * over `blendFrames` (default 64) at each edge. The tool must keep the selection's length.
   */
  function applyToRange(channels, startFrame, endFrame, tool, options) {
    const n = channels[0].length;
    const a = clamp(Math.round(startFrame), 0, n);
    const b = clamp(Math.round(endFrame), a, n);
    const blend = Math.min(Math.max(0, Math.round((options && options.blendFrames) != null ? options.blendFrames : 64)), (b - a) >> 1);
    const result = tool(crop(channels, a, b));
    const processed = Array.isArray(result) ? result : result.channels;
    return map(channels, (ch, c) => {
      const y = new Float32Array(ch);
      const p = processed[c];
      if (!p || p.length !== b - a) throw new Error("applyToRange: the tool changed the length of the selection.");
      for (let i = 0; i < p.length; i += 1) {
        let mix = 1;
        if (i < blend) mix = (i + 1) / (blend + 1);
        else if (i >= p.length - blend) mix = (p.length - i) / (blend + 1);
        y[a + i] = ch[a + i] * (1 - mix) + p[i] * mix;
      }
      return y;
    });
  }

  // What the editor's tool menu lists (ids are the function names above).
  const TOOLS = [
    { id: "normalizeLoudness", label: "Normalise (loudness)", params: [{ key: "targetLufs", min: -24, max: -9, def: -16, unit: " LUFS" }] },
    { id: "normalizePeak", label: "Normalise (peak)", params: [{ key: "targetDb", min: -12, max: 0, def: -1, unit: " dB" }] },
    { id: "gain", label: "Gain", params: [{ key: "db", min: -24, max: 24, def: 0, unit: " dB" }] },
    { id: "fade", label: "Fade in / out", params: [{ key: "inFrames", min: 0, def: 0 }, { key: "outFrames", min: 0, def: 0 }, { key: "shape", options: Object.keys(FADE_SHAPES), def: "sCurve" }] },
    { id: "reverse", label: "Reverse", params: [] },
    { id: "invert", label: "Invert polarity", params: [] },
    { id: "removeDc", label: "Remove DC offset", params: [] },
    { id: "declick", label: "Remove clicks", params: [{ key: "sensitivity", min: 1, max: 10, def: 5 }] },
    { id: "reduceNoise", label: "Reduce noise", params: [{ key: "reductionDb", min: 3, max: 30, def: 12, unit: " dB" }, { key: "sensitivity", min: 0.5, max: 6, def: 2 }] },
    { id: "timeStretch", label: "Time-stretch", params: [{ key: "ratio", min: 0.5, max: 2, def: 1 }] },
    { id: "pitchShift", label: "Pitch shift", params: [{ key: "semitones", min: -12, max: 12, def: 0 }] },
    { id: "trimSilence", label: "Trim silence", params: [{ key: "thresholdDb", min: -80, max: -20, def: -50, unit: " dB" }] }
  ];

  return {
    TOOLS,
    FADE_SHAPES,
    gain,
    invert,
    reverse,
    removeDc,
    crop,
    peakOf,
    fade,
    normalizePeak,
    normalizeLoudness,
    declick,
    noiseProfile,
    reduceNoise,
    timeStretch,
    pitchShift,
    findZeroCrossing,
    snapRangeToZeroCrossings,
    detectSilences,
    trimSilence,
    applyToRange
  };
});
