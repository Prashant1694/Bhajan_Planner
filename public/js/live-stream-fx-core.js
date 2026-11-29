/**
 * FX core: one stateful block processor per effect.
 *
 * The mixer engine (live-stream-mix-engine.js) runs these for both preview and export, so what you hear is
 * what you render, sample for sample. Each processor keeps its state between blocks (filters, envelopes,
 * delay lines, reverb tails), accepts parameter changes without a reset (automation), reports its latency
 * for plugin delay compensation, and can take an external sidechain where that makes sense.
 *
 * The algorithms are the ones in live-stream-dsp.js (process*Offline), ported line for line; with constant
 * parameters the output is identical to those functions (tests/studioFxCore.test.js). New here:
 *  - convolution reverb through a zero-latency FFT-partitioned convolver (the direct form was 0.1x realtime),
 *  - a causal look-ahead true-peak limiter (the offline one needs the whole file),
 *  - an optional high-quality oversampled saturation (4x polyphase FIR, ~85 dB alias rejection),
 *  - a loudness leveler (gated BS.1770 loudness follower) for the live stream and as a DAW insert.
 *
 * Buffers may be Float32Array or Float64Array; the mixer uses Float64Array throughout (64-bit bus).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./live-stream-dsp"));
  } else {
    root.LiveStreamFxCore = factory(root.LiveStreamDsp);
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function (Dsp) {
  "use strict";

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const dbToGain = (db) => Math.pow(10, db / 20);
  const gainToDb = (g) => (g > 0 ? 20 * Math.log10(g) : -Infinity);
  const bq = () => ({ x1: 0, x2: 0, y1: 0, y2: 0 });

  // Same arithmetic order as Dsp's applyBiquadInPlace, with the state kept between blocks.
  function runBiquad(arr, n, c, st) {
    const b0 = c.b0, b1 = c.b1, b2 = c.b2, a1 = c.a1, a2 = c.a2;
    let x1 = st.x1, x2 = st.x2, y1 = st.y1, y2 = st.y2;
    for (let i = 0; i < n; i += 1) {
      const x0 = arr[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = x0;
      y2 = y1;
      y1 = y0;
      arr[i] = y0;
    }
    st.x1 = x1; st.x2 = x2; st.y1 = y1; st.y2 = y2;
  }

  function cascade(stagesFn) {
    let stages = [];
    let stL = [];
    let stR = [];
    return {
      set(params, sr) {
        stages = stagesFn(params, sr);
        while (stL.length < stages.length) { stL.push(bq()); stR.push(bq()); }
        stL.length = stages.length;
        stR.length = stages.length;
      },
      run(L, R, n) {
        for (let s = 0; s < stages.length; s += 1) {
          runBiquad(L, n, stages[s], stL[s]);
          if (R) runBiquad(R, n, stages[s], stR[s]);
        }
      },
      reset() {
        stL = stL.map(bq);
        stR = stR.map(bq);
      }
    };
  }

  // ---------------------------------------------------------------------------------------------
  // FFT (complex radix-2, in place) and the zero-latency partitioned convolver
  // ---------------------------------------------------------------------------------------------
  // Per-stage twiddle tables (contiguous for each butterfly span) and no branch in the inner loop: the
  // forward and inverse transforms are separate loops. The inverse is not scaled (callers fold 1/n in).
  const fftCache = new Map();
  function getFft(n) {
    let f = fftCache.get(n);
    if (f) return f;
    const bits = Math.round(Math.log2(n));
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i += 1) {
      let r = 0;
      for (let b = 0; b < bits; b += 1) r |= ((i >>> b) & 1) << (bits - 1 - b);
      rev[i] = r;
    }
    const twRe = new Float64Array(Math.max(1, n));
    const twImF = new Float64Array(Math.max(1, n)); // forward: e^-i
    const twImI = new Float64Array(Math.max(1, n)); // inverse: e^+i
    for (let half = 1, off = 0; half < n; half <<= 1) {
      for (let k = 0; k < half; k += 1) {
        twRe[off + k] = Math.cos((Math.PI * k) / half);
        twImF[off + k] = -Math.sin((Math.PI * k) / half);
        twImI[off + k] = Math.sin((Math.PI * k) / half);
      }
      off += half;
    }
    function permute(re, im) {
      for (let i = 0; i < n; i += 1) {
        const j = rev[i];
        if (j > i) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
    }
    // ti: the twiddles' imaginary parts for the direction (forward or inverse). Short spans loop over the
    // twiddle first (each reused across the array); long spans walk the array in order (a 65536-point
    // transform was 8x slower per butterfly the other way round: cache misses).
    // top: the longest span to run (all of them by default).
    function stages(re, im, ti, top = n >> 1) {
      // span 2: twiddle 1
      for (let a = 0; a < n; a += 2) {
        const b = a + 1;
        const xr = re[b];
        const xi = im[b];
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
      for (let half = 2, off = 1; half <= top; half <<= 1) {
        const size = half << 1;
        if (half < 32) {
          for (let k = 0; k < half; k += 1) {
            const wr = twRe[off + k];
            const wi = ti[off + k];
            for (let a = k; a < n; a += size) {
              const b = a + half;
              const br = re[b];
              const bi = im[b];
              const xr = br * wr - bi * wi;
              const xi = br * wi + bi * wr;
              re[b] = re[a] - xr;
              im[b] = im[a] - xi;
              re[a] += xr;
              im[a] += xi;
            }
          }
        } else {
          for (let start = 0; start < n; start += size) {
            for (let k = 0; k < half; k += 1) {
              const a = start + k;
              const b = a + half;
              const wr = twRe[off + k];
              const wi = ti[off + k];
              const br = re[b];
              const bi = im[b];
              const xr = br * wr - bi * wi;
              const xi = br * wi + bi * wr;
              re[b] = re[a] - xr;
              im[b] = im[a] - xi;
              re[a] += xr;
              im[a] += xi;
            }
          }
        }
        off += half;
      }
    }
    // Decimation in frequency: natural order in, bins out in bit-reversed order (bin k at rev[k]), with no
    // permutation pass. Same loop orders as `stages`, run from the longest span down.
    function stagesDif(re, im, ti, top = n >> 1) {
      for (let half = top; half >= 2; half >>= 1) {
        const off = half - 1;
        const size = half << 1;
        if (half < 32) {
          for (let k = 0; k < half; k += 1) {
            const wr = twRe[off + k];
            const wi = ti[off + k];
            for (let a = k; a < n; a += size) {
              const b = a + half;
              const ar = re[a];
              const ai = im[a];
              const dr = ar - re[b];
              const di = ai - im[b];
              re[a] = ar + re[b];
              im[a] = ai + im[b];
              re[b] = dr * wr - di * wi;
              im[b] = dr * wi + di * wr;
            }
          }
        } else {
          for (let start = 0; start < n; start += size) {
            for (let k = 0; k < half; k += 1) {
              const a = start + k;
              const b = a + half;
              const wr = twRe[off + k];
              const wi = ti[off + k];
              const ar = re[a];
              const ai = im[a];
              const dr = ar - re[b];
              const di = ai - im[b];
              re[a] = ar + re[b];
              im[a] = ai + im[b];
              re[b] = dr * wr - di * wi;
              im[b] = dr * wi + di * wr;
            }
          }
        }
      }
      // span 1: twiddle 1
      for (let a = 0; a < n; a += 2) {
        const b = a + 1;
        const xr = re[b];
        const xi = im[b];
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
    f = {
      rev,
      forward: (re, im) => { permute(re, im); stages(re, im, twImF); },
      // unscaled inverse
      inverseRaw: (re, im) => { permute(re, im); stages(re, im, twImI); },
      // for convolution, where spectra are only multiplied bin by bin: the forward transform leaves bin k
      // at rev[k], and the (unscaled) inverse takes them in that order; no permutation pass either way
      forwardBr: (re, im) => stagesDif(re, im, twImF),
      inverseBrRaw: (re, im) => stages(re, im, twImI),
      // forwardBr of [a | b] (two halves of n / 2 each), the first stage done while copying them in
      forwardBrHalves(aRe, aIm, bRe, bIm, re, im) {
        const h = n >> 1;
        const off = h - 1;
        for (let k = 0; k < h; k += 1) {
          const ar = aRe[k];
          const ai = aIm[k];
          const br = bRe[k];
          const bi = bIm[k];
          re[k] = ar + br;
          im[k] = ai + bi;
          const dr = ar - br;
          const di = ai - bi;
          const wr = twRe[off + k];
          const wi = twImF[off + k];
          re[k + h] = dr * wr - di * wi;
          im[k + h] = dr * wi + di * wr;
        }
        if (h >= 2) stagesDif(re, im, twImF, h >> 1);
      },
      // inverseBrRaw, but only the second half of the output (n / 2 .. n - 1) is made: the last stage skips
      // the first half (overlap-save keeps only the second)
      inverseBrRawSecondHalf(re, im) {
        if (n < 4) {
          stages(re, im, twImI);
          return;
        }
        stages(re, im, twImI, n >> 2);
        const h = n >> 1;
        const off = h - 1;
        for (let k = 0; k < h; k += 1) {
          const b = k + h;
          const wr = twRe[off + k];
          const wi = twImI[off + k];
          const br = re[b];
          const bi = im[b];
          re[b] = re[k] - (br * wr - bi * wi);
          im[b] = im[k] - (br * wi + bi * wr);
        }
      },
      inverse: (re, im) => {
        permute(re, im);
        stages(re, im, twImI);
        const inv = 1 / n;
        for (let i = 0; i < n; i += 1) { re[i] *= inv; im[i] *= inv; }
      }
    };
    fftCache.set(n, f);
    return f;
  }

  const CONV_HEAD = 64;
  const CONV_LEVELS = [64, 256, 1024, 4096, 16384];

  /**
   * Two channels, each y[n] = sum_k ir[k] x[n-k], exactly, with no added latency. The first 64 taps run as
   * a direct FIR; the rest in FFT partitions of 64 / 256 / 1024 / 4096 / 16384 samples (each level starts at an
   * offset >= its own size, so its result is ready before it is needed). Both channels share one complex
   * FFT per block (left in the real part, right in the imaginary part: both are real), and the products
   * run over half the spectrum. About three times the speed of two separate convolvers.
   */
  function createStereoConvolver(irL, irR) {
    const lenL = irL.length;
    const lenR = irR.length;
    const irLen = Math.max(lenL, lenR);
    const H = CONV_HEAD;
    const headL = new Float64Array(H);
    const headR = new Float64Array(H);
    for (let i = 0; i < Math.min(H, lenL); i += 1) headL[i] = irL[i];
    for (let i = 0; i < Math.min(H, lenR); i += 1) headR[i] = irR[i];
    const headLen = Math.min(H, irLen);
    // History as a doubled ring: the last H samples are contiguous, newest at hpos + H.
    const histL = new Float64Array(2 * H);
    const histR = new Float64Array(2 * H);
    let hpos = 0;
    const levels = [];
    let pos = H;
    let maxAhead = 2;
    for (let li = 0; li < CONV_LEVELS.length && pos < irLen; li += 1) {
      const S = CONV_LEVELS[li];
      const end = li === CONV_LEVELS.length - 1 ? irLen : Math.min(irLen, CONV_LEVELS[li + 1]);
      const P = Math.ceil((end - pos) / S);
      const N = 2 * S;
      const M = S + 1; // bins 0..N/2
      const fft = getFft(N);
      const scale = 0.5 / N; // the input unpacking's 1/2 and the unscaled inverse, folded into H
      // The spectra stay in forwardBr's bit-reversed order. Bins k and N-k form a pair; the half spectra
      // (input, impulse, sums) hold one value per pair, in pair order: positions 0 and 1 (bins 0 and N/2)
      // pair with themselves, and in each block [b, 2b) position j pairs with 3b - 1 - j. Every loop below
      // then walks memory in order (indexing by rev[k] jumped across the arrays: cache misses).
      const atK = new Uint32Array(M);
      const atNK = new Uint32Array(M);
      atK[1] = 1;
      atNK[1] = 1;
      for (let blk = 2, t = 2; blk < N; blk <<= 1) {
        for (let j = blk; j < blk + (blk >> 1); j += 1, t += 1) {
          atK[t] = j;
          atNK[t] = 3 * blk - 1 - j;
        }
      }
      const HLre = [], HLim = [], HRre = [], HRim = [];
      const zr = new Float64Array(N);
      const zi = new Float64Array(N);
      for (let p = 0; p < P; p += 1) {
        zr.fill(0);
        zi.fill(0);
        for (let j = 0; j < S; j += 1) {
          const idx = pos + p * S + j;
          if (idx < end) {
            zr[j] = idx < lenL ? irL[idx] : 0;
            zi[j] = idx < lenR ? irR[idx] : 0;
          }
        }
        fft.forwardBr(zr, zi);
        const a = new Float64Array(M), b = new Float64Array(M), c = new Float64Array(M), d = new Float64Array(M);
        for (let t = 0; t < M; t += 1) {
          const pk = atK[t], pn = atNK[t];
          // HL = (Z[k] + conj Z[N-k]) / 2, HR = (Z[k] - conj Z[N-k]) / 2i, each times `scale`
          a[t] = 0.5 * (zr[pk] + zr[pn]) * scale;
          b[t] = 0.5 * (zi[pk] - zi[pn]) * scale;
          c[t] = 0.5 * (zi[pk] + zi[pn]) * scale;
          d[t] = 0.5 * (zr[pn] - zr[pk]) * scale;
        }
        HLre.push(a); HLim.push(b); HRre.push(c); HRim.push(d);
      }
      const slot = () => Array.from({ length: P }, () => new Float64Array(M));
      levels.push({
        S, P, N, M, segStart: pos, fft, HLre, HLim, HRre, HRim, atK, atNK,
        XLre: slot(), XLim: slot(), XRre: slot(), XRim: slot(),
        fdlIdx: 0,
        prevL: new Float64Array(S), prevR: new Float64Array(S),
        curL: new Float64Array(S), curR: new Float64Array(S),
        fill: 0,
        zr: new Float64Array(N), zi: new Float64Array(N),
        aLr: new Float64Array(M), aLi: new Float64Array(M), aRr: new Float64Array(M), aRi: new Float64Array(M)
      });
      maxAhead = Math.max(maxAhead, pos + S + 2);
      pos = end;
    }
    let ringLen = 2;
    while (ringLen < maxAhead + 2) ringLen <<= 1;
    const ringL = new Float64Array(ringLen);
    const ringR = new Float64Array(ringLen);
    const rmask = ringLen - 1;
    let n = 0;

    function runLevel(lv, blockStart) {
      const { S, M, P } = lv;
      const zr = lv.zr;
      const zi = lv.zi;
      // the block [previous | current], left in zr and right in zi, straight into the transform
      lv.fft.forwardBrHalves(lv.prevL, lv.prevR, lv.curL, lv.curR, zr, zi);
      // unpack this block's spectra (times 2; H carries the 1/2) into the delay line
      const atK = lv.atK, atNK = lv.atNK;
      const xLr = lv.XLre[lv.fdlIdx], xLi = lv.XLim[lv.fdlIdx], xRr = lv.XRre[lv.fdlIdx], xRi = lv.XRim[lv.fdlIdx];
      for (let k = 0; k < M; k += 1) {
        const pk = atK[k], pn = atNK[k];
        const r1 = zr[pk], i1 = zi[pk], r2 = zr[pn], i2 = zi[pn];
        xLr[k] = r1 + r2;
        xLi[k] = i1 - i2;
        xRr[k] = i1 + i2;
        xRi[k] = r2 - r1;
      }
      // the products: the newest block with the first partition sets the sums (no clearing pass), the
      // older blocks with the later partitions add to them
      const aLr = lv.aLr, aLi = lv.aLi, aRr = lv.aRr, aRi = lv.aRi;
      {
        const hLr = lv.HLre[0], hLi = lv.HLim[0], hRr = lv.HRre[0], hRi = lv.HRim[0];
        for (let k = 0; k < M; k += 1) {
          const lr = xLr[k], li = xLi[k], rr = xRr[k], ri = xRi[k];
          const gr = hLr[k], gi = hLi[k], er = hRr[k], ei = hRi[k];
          aLr[k] = lr * gr - li * gi;
          aLi[k] = lr * gi + li * gr;
          aRr[k] = rr * er - ri * ei;
          aRi[k] = rr * ei + ri * er;
        }
      }
      for (let p = 1; p < P; p += 1) {
        const q = (lv.fdlIdx - p + P) % P;
        const Lr = lv.XLre[q], Li = lv.XLim[q], Rr = lv.XRre[q], Ri = lv.XRim[q];
        const hLr = lv.HLre[p], hLi = lv.HLim[p], hRr = lv.HRre[p], hRi = lv.HRim[p];
        for (let k = 0; k < M; k += 1) {
          const lr = Lr[k], li = Li[k], rr = Rr[k], ri = Ri[k];
          const gr = hLr[k], gi = hLi[k], er = hRr[k], ei = hRi[k];
          aLr[k] += lr * gr - li * gi;
          aLi[k] += lr * gi + li * gr;
          aRr[k] += rr * er - ri * ei;
          aRi[k] += rr * ei + ri * er;
        }
      }
      // W = YL + i YR, back in bit-reversed order: bin k of each pair directly, its partner N - k from
      // conjugate symmetry (pairs 0 and 1 are their own partners)
      for (let t = 0; t < M; t += 1) {
        const pk = atK[t];
        zr[pk] = aLr[t] - aRi[t];
        zi[pk] = aLi[t] + aRr[t];
      }
      for (let t = 2; t < M; t += 1) {
        const pn = atNK[t];
        zr[pn] = aLr[t] + aRi[t];
        zi[pn] = aRr[t] - aLi[t];
      }
      lv.fft.inverseBrRawSecondHalf(zr, zi);
      const base = blockStart + lv.segStart;
      for (let j = 0; j < S; j += 1) {
        const at = (base + j) & rmask;
        ringL[at] += zr[S + j];
        ringR[at] += zi[S + j];
      }
      lv.fdlIdx = (lv.fdlIdx + 1) % P;
      let t = lv.prevL; lv.prevL = lv.curL; lv.curL = t;
      t = lv.prevR; lv.prevR = lv.curR; lv.curR = t;
      lv.fill = 0;
    }

    const first = levels[0] || null;
    return {
      length: irLen,
      /** inL / inR -> outL / outR, `count` samples; outputs may be the inputs (in place). */
      process(inL, inR, outL, outR, count) {
        let i = 0;
        while (i < count) {
          // a run never crosses the smallest level's block end, so no level runs in the middle of it
          const run = first ? Math.min(count - i, first.S - first.fill) : count - i;
          // the run's input goes to the FFT levels first: the outputs may overwrite it (a level only adds
          // to samples after this run, so the order does not change the result)
          for (let l = 0; l < levels.length; l += 1) {
            const lv = levels[l];
            for (let j = 0; j < run; j += 1) {
              lv.curL[lv.fill + j] = inL[i + j];
              lv.curR[lv.fill + j] = inR[i + j];
            }
            lv.fill += run;
          }
          for (let j = 0; j < run; j += 1) {
            const xl = inL[i + j];
            const xr = inR[i + j];
            histL[hpos] = xl; histL[hpos + H] = xl;
            histR[hpos] = xr; histR[hpos + H] = xr;
            const top = hpos + H;
            // two sums per channel (even and odd taps), so the additions do not wait on each other
            let accL = 0;
            let accR = 0;
            let accL1 = 0;
            let accR1 = 0;
            let k = 0;
            for (; k + 1 < headLen; k += 2) {
              accL += headL[k] * histL[top - k];
              accR += headR[k] * histR[top - k];
              accL1 += headL[k + 1] * histL[top - k - 1];
              accR1 += headR[k + 1] * histR[top - k - 1];
            }
            if (k < headLen) {
              accL += headL[k] * histL[top - k];
              accR += headR[k] * histR[top - k];
            }
            hpos = hpos + 1 === H ? 0 : hpos + 1;
            const ri = (n + j) & rmask;
            outL[i + j] = accL + accL1 + ringL[ri];
            outR[i + j] = accR + accR1 + ringR[ri];
            ringL[ri] = 0;
            ringR[ri] = 0;
          }
          n += run;
          i += run;
          for (let l = 0; l < levels.length; l += 1) {
            const lv = levels[l];
            if (lv.fill === lv.S) runLevel(lv, n - lv.S);
          }
        }
      },
      reset() {
        histL.fill(0);
        histR.fill(0);
        ringL.fill(0);
        ringR.fill(0);
        hpos = 0;
        n = 0;
        levels.forEach((lv) => {
          [lv.XLre, lv.XLim, lv.XRre, lv.XRim].forEach((s) => s.forEach((a) => a.fill(0)));
          lv.prevL.fill(0); lv.prevR.fill(0); lv.curL.fill(0); lv.curR.fill(0);
          lv.fill = 0;
          lv.fdlIdx = 0;
        });
      }
    };
  }

  /** One channel (the stereo convolver with a silent second channel): process(inp, out, count). */
  function createConvolver(ir) {
    const sc = createStereoConvolver(ir, new Float32Array(0));
    let zeros = new Float64Array(0);
    let junk = new Float64Array(0);
    return {
      length: ir.length,
      process(inp, out, count) {
        if (zeros.length < count) {
          zeros = new Float64Array(count);
          junk = new Float64Array(count);
        }
        sc.process(inp, zeros, out, junk, count);
      },
      reset: () => sc.reset()
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Processors. Each: { latency, process(L, R, n, key), setParams(p), reset(), meter? }
  // R may be null (mono). key = { L, R } is an external sidechain signal (same length) or null.
  // ---------------------------------------------------------------------------------------------
  function eqProcessor(params, sr) {
    let linear = false;
    let p = params || {};
    const iir = cascade((q, fs) => Dsp.buildEqStages(q, fs));
    let conv = null;
    let zeros = null;
    let junk = null;
    function build() {
      linear = Number(p.linearPhase) === 1 && !p.bypass;
      if (linear) {
        const kernel = Dsp.buildLinearPhaseEqKernel(p, sr, 513);
        conv = createStereoConvolver(kernel, kernel);
      } else {
        iir.set(p, sr);
      }
    }
    build();
    return {
      get latency() { return linear ? 256 : 0; },
      process(L, R, n) {
        if (p.bypass) return;
        if (!linear) { iir.run(L, R, n); return; }
        if (R) {
          conv.process(L, R, L, R, n); // in place
          return;
        }
        if (!zeros || zeros.length < n) {
          zeros = new Float64Array(n);
          junk = new Float64Array(n);
        }
        conv.process(L, zeros, L, junk, n);
      },
      setParams(next) {
        const wasLinear = linear;
        p = next || {};
        if (Number(p.linearPhase) === 1 || wasLinear) build();
        else iir.set(p, sr);
      },
      reset() { iir.reset(); build(); }
    };
  }

  function filterProcessor(params, sr) {
    const stagesOf = (p, fs) => {
      const hpfHz = Number(p.hpfHz) || 20;
      const lpfHz = Number(p.lpfHz) || 20000;
      const q = clamp(Number(p.q) || 0.7071, 0.3, 8);
      const stages = [];
      if (hpfHz > 22) {
        const cH = Dsp.computeBiquadCoeffs("highpass", hpfHz, q, 0, fs);
        stages.push(cH);
        if (Number(p.slope) === 24) stages.push(cH);
      }
      if (lpfHz < 19500) {
        const cL = Dsp.computeBiquadCoeffs("lowpass", lpfHz, q, 0, fs);
        stages.push(cL);
        if (Number(p.slope) === 24) stages.push(cL);
      }
      return stages;
    };
    const c = cascade(stagesOf);
    c.set(params || {}, sr);
    return { latency: 0, process: (L, R, n) => c.run(L, R, n), setParams: (p) => c.set(p || {}, sr), reset: () => c.reset() };
  }

  function consoleEqProcessor(params, sr) {
    const c = cascade((p, fs) => Dsp.buildConsoleEqStages(p, fs));
    c.set(params || {}, sr);
    return { latency: 0, process: (L, R, n) => c.run(L, R, n), setParams: (p) => c.set(p || {}, sr), reset: () => c.reset() };
  }

  function compressorProcessor(params, sr) {
    let thr, ratio, knee, makeup, peakMode, mix, scCoeff, attCoeff, relCoeff;
    let sx1L = 0, sx2L = 0, sy1L = 0, sy2L = 0, sx1R = 0, sx2R = 0, sy1R = 0, sy2R = 0;
    let envSq = 0, smoothGrDb = 0;
    const meter = { grDb: 0 };
    function setParams(p) {
      p = p || {};
      thr = Number(p.threshold ?? -18);
      ratio = Math.max(1, Number(p.ratio ?? 3.5));
      knee = Math.max(0, Number(p.knee ?? 10));
      const attMs = Math.max(0.5, Number(p.attackMs ?? 8));
      const relMs = Math.max(10, Number(p.releaseMs ?? 180));
      makeup = dbToGain(Number(p.makeupDb ?? 0));
      peakMode = Boolean(p.peakMode || p.detection === "peak");
      mix = clamp(Number(p.mix ?? 100) / 100, 0, 1);
      scCoeff = Dsp.computeBiquadCoeffs("highpass", Number(p.scHpfHz ?? 60), 0.7071, 0, sr);
      attCoeff = Math.exp(-1 / Math.max(1, (sr * attMs) / 1000));
      relCoeff = Math.exp(-1 / Math.max(1, (sr * relMs) / 1000));
    }
    setParams(params);
    return {
      latency: 0,
      meter,
      setParams,
      process(L, R, n, key) {
        const kL = key && key.L ? key.L : null;
        const kR = key && key.L ? (key.R || key.L) : null;
        let maxGr = 0;
        for (let i = 0; i < n; i += 1) {
          const rawL = L[i];
          const rawR = R ? R[i] : rawL;
          const detL = kL ? kL[i] : rawL;
          const detR = kL ? kR[i] : rawR;
          const stereoDet = Boolean(R) || Boolean(kL);
          const scL = scCoeff.b0 * detL + scCoeff.b1 * sx1L + scCoeff.b2 * sx2L - scCoeff.a1 * sy1L - scCoeff.a2 * sy2L;
          sx2L = sx1L; sx1L = detL; sy2L = sy1L; sy1L = scL;
          const scR = stereoDet
            ? scCoeff.b0 * detR + scCoeff.b1 * sx1R + scCoeff.b2 * sx2R - scCoeff.a1 * sy1R - scCoeff.a2 * sy2R
            : scL;
          sx2R = sx1R; sx1R = detR; sy2R = sy1R; sy1R = scR;

          if (peakMode) {
            const pkSq = Math.max(scL * scL, scR * scR);
            envSq = pkSq > envSq ? pkSq : relCoeff * envSq + (1 - relCoeff) * pkSq;
          } else {
            const energy = 0.5 * (scL * scL + scR * scR);
            const c = energy > envSq ? attCoeff : relCoeff;
            envSq = c * envSq + (1 - c) * energy;
          }
          const envDb = gainToDb(Math.sqrt(Math.max(1e-12, envSq)));
          let targetGr = 0;
          if (knee > 0 && Math.abs(envDb - thr) <= knee * 0.5) {
            const d = envDb - thr + knee * 0.5;
            targetGr = ((1 - 1 / ratio) * d * d) / (2 * knee);
          } else if (envDb > thr) {
            targetGr = (envDb - thr) * (1 - 1 / ratio);
          }
          smoothGrDb = 0.8 * smoothGrDb + 0.2 * targetGr;
          if (smoothGrDb > maxGr) maxGr = smoothGrDb;
          const wetGain = dbToGain(-smoothGrDb) * makeup;
          L[i] = rawL * (1 - mix) + rawL * wetGain * mix;
          if (R) R[i] = rawR * (1 - mix) + rawR * wetGain * mix;
        }
        meter.grDb = -maxGr;
      },
      reset() {
        sx1L = sx2L = sy1L = sy2L = sx1R = sx2R = sy1R = sy2R = 0;
        envSq = 0;
        smoothGrDb = 0;
      }
    };
  }

  function gateChannel() {
    return { env: 0, hold: 0, gain: 1, open: false, x1: 0, x2: 0, y1: 0, y2: 0 };
  }

  function gateProcessor(params, sr) {
    let openLin, closeLin, holdSamples, floorGain, scHpf, attackStep, releaseStep;
    const envCoeff = Math.exp(-1 / Math.max(1, Math.round(sr * 0.008)));
    const chL = gateChannel();
    const chR = gateChannel();
    const meter = { grDb: 0 };
    function setParams(p) {
      p = p || {};
      const thrDb = Number(p.thresholdDb ?? -48);
      const hystDb = Math.max(0, Number(p.hysteresisDb ?? 4));
      openLin = dbToGain(thrDb);
      closeLin = dbToGain(thrDb - hystDb);
      holdSamples = Math.max(1, Math.round((sr * Number(p.holdMs ?? 90)) / 1000));
      const releaseSamples = Math.max(1, Math.round((sr * Number(p.releaseMs ?? 220)) / 1000));
      const attackSamples = Math.max(1, Math.round((sr * Number(p.attackMs ?? 4)) / 1000));
      floorGain = p.rangeDb != null ? dbToGain(Math.min(0, Number(p.rangeDb))) : dbToGain(-18);
      const scHz = Number(p.scHpfHz ?? 80);
      scHpf = scHz > 22 ? Dsp.computeBiquadCoeffs("highpass", scHz, 0.7071, 0, sr) : null;
      attackStep = 1 / attackSamples;
      releaseStep = (1 - floorGain) / releaseSamples;
    }
    function run(arr, n, st, keyArr) {
      let minGain = 1;
      for (let i = 0; i < n; i += 1) {
        const s = arr[i];
        const src = keyArr ? keyArr[i] : s;
        let det = src;
        if (scHpf) {
          det = scHpf.b0 * src + scHpf.b1 * st.x1 + scHpf.b2 * st.x2 - scHpf.a1 * st.y1 - scHpf.a2 * st.y2;
          st.x2 = st.x1; st.x1 = src; st.y2 = st.y1; st.y1 = det;
        }
        const absVal = Math.abs(det);
        st.env = absVal > st.env ? absVal : st.env * envCoeff + absVal * (1 - envCoeff);
        if (st.env >= openLin) {
          st.open = true;
          st.hold = holdSamples;
        } else if (st.hold > 0) {
          st.hold -= 1;
        } else if (st.env < closeLin) {
          st.open = false;
        }
        st.gain = st.open ? Math.min(1, st.gain + attackStep) : Math.max(floorGain, st.gain - releaseStep);
        if (st.gain < minGain) minGain = st.gain;
        arr[i] = s * st.gain;
      }
      return minGain;
    }
    setParams(params);
    return {
      latency: 0,
      meter,
      setParams,
      process(L, R, n, key) {
        const kL = key && key.L ? key.L : null;
        const kR = key && key.L ? (key.R || key.L) : null;
        let g = run(L, n, chL, kL);
        if (R) g = Math.min(g, run(R, n, chR, kR));
        meter.grDb = gainToDb(g);
      },
      reset() {
        Object.assign(chL, gateChannel());
        Object.assign(chR, gateChannel());
      }
    };
  }

  function deesserProcessor(params, sr) {
    let bp, thrDb, maxCutDb, attCoeff, relCoeff, wideband;
    let x1L = 0, x2L = 0, y1L = 0, y2L = 0, x1R = 0, x2R = 0, y1R = 0, y2R = 0;
    let env = 0, smoothGain = 1;
    const meter = { grDb: 0 };
    function setParams(p) {
      p = p || {};
      const freqHz = clamp(Number(p.freqHz ?? 6500), 2500, 12000);
      const q = clamp(Number(p.q ?? 3.2), 0.8, 8);
      thrDb = Number(p.thresholdDb ?? -26);
      maxCutDb = clamp(Number(p.cutDb ?? 4), 0, 15);
      const attMs = Math.max(0.2, Number(p.attackMs ?? 1.5));
      const relMs = Math.max(10, Number(p.releaseMs ?? 65));
      wideband = Boolean(p.wideband);
      bp = Dsp.computeBiquadCoeffs("bandpass", freqHz, q, 0, sr);
      attCoeff = Math.exp(-1 / Math.max(1, (sr * attMs) / 1000));
      relCoeff = Math.exp(-1 / Math.max(1, (sr * relMs) / 1000));
    }
    setParams(params);
    return {
      latency: 0,
      meter,
      setParams,
      process(L, R, n) {
        if (maxCutDb <= 0.01) return;
        let minGain = 1;
        for (let i = 0; i < n; i += 1) {
          const sL = L[i];
          const bpL = bp.b0 * sL + bp.b1 * x1L + bp.b2 * x2L - bp.a1 * y1L - bp.a2 * y2L;
          x2L = x1L; x1L = sL; y2L = y1L; y1L = bpL;
          let bpR = bpL;
          let sR = 0;
          if (R) {
            sR = R[i];
            bpR = bp.b0 * sR + bp.b1 * x1R + bp.b2 * x2R - bp.a1 * y1R - bp.a2 * y2R;
            x2R = x1R; x1R = sR; y2R = y1R; y1R = bpR;
          }
          const sibAbs = Math.max(Math.abs(bpL), Math.abs(bpR));
          const c = sibAbs > env ? attCoeff : relCoeff;
          env = c * env + (1 - c) * sibAbs;
          const sibDb = gainToDb(env);
          const redDb = sibDb > thrDb ? Math.min(maxCutDb, (sibDb - thrDb) * 0.75) : 0;
          const gTarget = dbToGain(-redDb);
          smoothGain = 0.85 * smoothGain + 0.15 * gTarget;
          if (smoothGain < minGain) minGain = smoothGain;
          if (wideband) {
            L[i] = sL * smoothGain;
            if (R) R[i] = sR * smoothGain;
          } else {
            L[i] = (sL - bpL) + bpL * smoothGain;
            if (R) R[i] = (sR - bpR) + bpR * smoothGain;
          }
        }
        meter.grDb = gainToDb(minGain);
      },
      reset() {
        x1L = x2L = y1L = y2L = x1R = x2R = y1R = y2R = 0;
        env = 0;
        smoothGain = 1;
      }
    };
  }

  // 4x polyphase FIR pair for the high-quality saturation: 129-tap Kaiser (beta 9) low-pass at fs/8 of the
  // 4x rate, used once to interpolate and once to decimate. 16 + 16 samples of delay at the base rate.
  const OS_TAPS = 129;
  let osKernel = null;
  function getOsKernel() {
    if (osKernel) return osKernel;
    const k = new Float64Array(OS_TAPS);
    const M = (OS_TAPS - 1) / 2;
    const beta = 9;
    const i0 = (x) => {
      let sum = 1, term = 1;
      for (let m = 1; m < 40; m += 1) {
        term *= (x / (2 * m)) * (x / (2 * m));
        sum += term;
        if (term < 1e-14 * sum) break;
      }
      return sum;
    };
    const fc = 0.5 / 4 * 0.92; // normalised to the 4x rate; a little below fs/8 so 20 kHz stays flat
    let sum = 0;
    for (let n = 0; n < OS_TAPS; n += 1) {
      const d = n - M;
      const sinc = d === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * d) / (Math.PI * d);
      const w = i0(beta * Math.sqrt(1 - (d / M) * (d / M))) / i0(beta);
      k[n] = sinc * w;
      sum += k[n];
    }
    for (let n = 0; n < OS_TAPS; n += 1) k[n] /= sum;
    osKernel = k;
    return k;
  }

  function satChannel() {
    return { prev: 0, aa: 0, hpPrev: 0, hpOut: 0, lp: bq(), up: new Float64Array(64), upPos: 0, dn: new Float64Array(256), dnPos: 0, dry: new Float64Array(64), dryPos: 0 };
  }

  function saturationProcessor(params, sr) {
    let k, bias, dcOffset, normFactor, mix, outTrim, lpCoeff, hq;
    const dcAlpha = Math.exp((-2 * Math.PI * 18) / sr);
    const aaAlpha = Math.exp((-2 * Math.PI * (sr * 0.42)) / (sr * 4));
    const chL = satChannel();
    const chR = satChannel();
    function setParams(p) {
      p = p || {};
      const mode = Number(p.mode) === 1 || p.mode === "tube" ? 1 : 0;
      const drivePct = clamp(Number(p.drive ?? 22), 0, 100);
      bias = mode === 1 ? (clamp(Number(p.bias ?? 10), 0, 60) / 100) * 0.32 : 0;
      mix = clamp(Number(p.mix ?? 35) / 100, 0, 1);
      const toneHz = clamp(Number(p.toneHz ?? 11000), 2500, 20000);
      const autoGain = p.autoGain !== 0 && p.autoGain !== false;
      outTrim = dbToGain(clamp(Number(p.outputDb ?? 0), -18, 12));
      const driveNorm = drivePct / 100;
      k = driveNorm * 5.0 + 0.05;
      dcOffset = bias > 0 ? Math.tanh(k * bias) : 0;
      normFactor = autoGain ? 1 / Math.max(0.05, k * (1 - driveNorm * 0.32)) : 1 / Math.max(0.05, Math.tanh(k));
      lpCoeff = Dsp.computeBiquadCoeffs("lowpass", toneHz, 0.7071, 0, sr);
      hq = Number(p.hq) === 1;
    }
    // The original: linear-interpolated 4x with a one-pole anti-alias filter (kept bit-compatible).
    function classic(arr, n, st) {
      for (let i = 0; i < n; i += 1) {
        const cur = arr[i];
        let acc = 0;
        for (let s = 1; s <= 4; s += 1) {
          const interp = st.prev + (cur - st.prev) * (s * 0.25);
          const sat = (Math.tanh(k * (interp + bias)) - dcOffset) * normFactor;
          st.aa = (1 - aaAlpha) * sat + aaAlpha * st.aa;
          acc = st.aa;
        }
        st.prev = cur;
        st.hpOut = dcAlpha * (st.hpOut + acc - st.hpPrev);
        st.hpPrev = acc;
        arr[i] = (cur * (1 - mix) + st.hpOut * mix) * outTrim;
      }
      runBiquad(arr, n, lpCoeff, st.lp);
    }
    // High quality: band-limited 4x up, shape, band-limited 4x down. Dry is delayed to stay aligned.
    function highQuality(arr, n, st) {
      const h = getOsKernel();
      for (let i = 0; i < n; i += 1) {
        const cur = arr[i];
        st.up[st.upPos] = cur;
        for (let ph = 0; ph < 4; ph += 1) {
          // interpolated sample 4m+ph = 4 * sum_j h[4j+ph] x[m-j]
          let u = 0;
          for (let j = 0, t = ph; t < OS_TAPS; j += 1, t += 4) u += h[t] * st.up[(st.upPos - j) & 63];
          u *= 4;
          const sat = (Math.tanh(k * (u + bias)) - dcOffset) * normFactor;
          st.dn[st.dnPos] = sat;
          st.dnPos = (st.dnPos + 1) & 255;
        }
        st.upPos = (st.upPos + 1) & 63;
        let y = 0;
        for (let t = 0; t < OS_TAPS; t += 1) y += h[t] * st.dn[(st.dnPos - 1 - t) & 255];
        st.hpOut = dcAlpha * (st.hpOut + y - st.hpPrev);
        st.hpPrev = y;
        st.dry[st.dryPos] = cur;
        const dry = st.dry[(st.dryPos - 32) & 63];
        st.dryPos = (st.dryPos + 1) & 63;
        arr[i] = (dry * (1 - mix) + st.hpOut * mix) * outTrim;
      }
      runBiquad(arr, n, lpCoeff, st.lp);
    }
    setParams(params);
    return {
      get latency() { return hq ? 32 : 0; },
      setParams,
      process(L, R, n) {
        const fn = hq ? highQuality : classic;
        fn(L, n, chL);
        if (R) fn(R, n, chR);
      },
      reset() {
        Object.assign(chL, satChannel());
        Object.assign(chR, satChannel());
      }
    };
  }

  function buildReverbIr(p, sr) {
    if (p.customIrData && Array.isArray(p.customIrData.left) && p.customIrData.left.length > 0) {
      const cap = Math.min(p.customIrData.left.length, sr * 4);
      const l = new Float32Array(p.customIrData.left.slice(0, cap));
      const r = Array.isArray(p.customIrData.right) ? new Float32Array(p.customIrData.right.slice(0, cap)) : l;
      return { l, r };
    }
    const mockCtx = {
      sampleRate: sr,
      createBuffer(ch, len) {
        const arrs = Array.from({ length: ch }, () => new Float32Array(len));
        return { numberOfChannels: ch, length: len, getChannelData: (idx) => arrs[idx] };
      }
    };
    const buf = Dsp.buildHallImpulseResponse(mockCtx, p);
    return { l: buf.getChannelData(0), r: buf.getChannelData(1) };
  }

  const REVERB_SHAPE_KEYS = ["decay", "preDelayMs", "roomSize", "toneHz", "lfDampHz", "earlyLevel", "stereoWidth", "preset"];

  function reverbProcessor(params, sr) {
    let p = Object.assign({}, params || {});
    let wetGain, dryGain, conv, irSeconds;
    let wetL = null, wetR = null, inR = null;
    function gains() {
      const wetPct = clamp(Number(p.wet ?? 16), 0, 100);
      wetGain = (wetPct / 100) * 0.85;
      dryGain = 1 - (wetPct / 100) * 0.25;
    }
    function build() {
      const ir = buildReverbIr(p, sr);
      const irLen = Math.min(ir.l.length, sr * 3);
      conv = createStereoConvolver(ir.l.subarray(0, irLen), ir.r.subarray(0, irLen));
      irSeconds = irLen / sr;
    }
    gains();
    build();
    return {
      latency: 0,
      get tailSeconds() { return irSeconds; },
      setParams(next) {
        const prev = p;
        p = Object.assign({}, next || {});
        gains();
        if (REVERB_SHAPE_KEYS.some((key) => prev[key] !== p[key]) || prev.customIrData !== p.customIrData) build();
      },
      process(L, R, n) {
        if (!wetL || wetL.length < n) {
          wetL = new Float64Array(n);
          wetR = new Float64Array(n);
          inR = new Float64Array(n);
        }
        // mono input feeds both halves of the stereo response, as the offline version does
        if (R) inR.set(R.subarray(0, n));
        else inR.set(L.subarray(0, n));
        conv.process(L, inR, wetL, wetR, n);
        for (let i = 0; i < n; i += 1) {
          L[i] = L[i] * dryGain + wetL[i] * wetGain;
          if (R) R[i] = R[i] * dryGain + wetR[i] * wetGain;
        }
      },
      reset() { conv.reset(); }
    };
  }

  function delayProcessor(params, sr) {
    const maxDelay = Math.ceil(sr * 2.0) + 16;
    const bufL = new Float32Array(maxDelay);
    const bufR = new Float32Array(maxDelay);
    let wIdx = 0;
    let t = 0;
    let fb, wetGain, pingPong, widthFactor, modDepthSamples, hpf, lpf, baseDelayL, baseDelayR, tail = 0;
    let hx1L = 0, hx2L = 0, hy1L = 0, hy2L = 0, lx1L = 0, lx2L = 0, ly1L = 0, ly2L = 0;
    let hx1R = 0, hx2R = 0, hy1R = 0, hy2R = 0, lx1R = 0, lx2R = 0, ly1R = 0, ly2R = 0;
    function setParams(p) {
      p = p || {};
      const times = Dsp.resolveDelayTimesMs(p);
      fb = clamp(Number(p.feedback ?? 25) / 100, 0, 0.85);
      wetGain = clamp(Number(p.wet ?? 15) / 100, 0, 0.85);
      pingPong = Boolean(p.pingPong);
      widthFactor = clamp(Number(p.stereoWidth ?? 110) / 100, 0, 1.5);
      modDepthSamples = clamp(Number(p.modDepthMs ?? 0.6), 0, 3) * (sr / 1000);
      hpf = Dsp.computeBiquadCoeffs("highpass", clamp(Number(p.hpfHz ?? 220), 20, 1500), 0.7071, 0, sr);
      lpf = Dsp.computeBiquadCoeffs("lowpass", clamp(Number(p.toneHz ?? 4500), 500, 18000), 0.7071, 0, sr);
      baseDelayL = Math.max(1, (times.leftMs / 1000) * sr);
      baseDelayR = Math.max(1, (times.rightMs / 1000) * sr);
      const rings = Math.min(20, Math.max(1, Math.ceil(Math.log(0.001) / Math.log(Math.max(0.05, fb)))));
      tail = Math.min(4.5, (Math.max(times.leftMs, times.rightMs) / 1000) * rings);
    }
    setParams(params);
    return {
      latency: 0,
      get tailSeconds() { return tail; },
      setParams,
      process(L, R, n) {
        for (let i = 0; i < n; i += 1) {
          const inL = L[i];
          const inR = R ? R[i] : inL;
          const mod = modDepthSamples > 0 ? Math.sin((2 * Math.PI * 0.65 * t) / sr) * modDepthSamples : 0;
          t += 1;
          const dL = clamp(baseDelayL + mod, 1, maxDelay - 4);
          const dR = clamp(baseDelayR - mod, 1, maxDelay - 4);
          const rpL = (wIdx - dL + maxDelay) % maxDelay;
          const iL0 = Math.floor(rpL);
          const fL = rpL - iL0;
          const tapL = bufL[iL0] * (1 - fL) + bufL[(iL0 + 1) % maxDelay] * fL;
          const rpR = (wIdx - dR + maxDelay) % maxDelay;
          const iR0 = Math.floor(rpR);
          const fR = rpR - iR0;
          const tapR = bufR[iR0] * (1 - fR) + bufR[(iR0 + 1) % maxDelay] * fR;

          const fhL = hpf.b0 * tapL + hpf.b1 * hx1L + hpf.b2 * hx2L - hpf.a1 * hy1L - hpf.a2 * hy2L;
          hx2L = hx1L; hx1L = tapL; hy2L = hy1L; hy1L = fhL;
          const flL = lpf.b0 * fhL + lpf.b1 * lx1L + lpf.b2 * lx2L - lpf.a1 * ly1L - lpf.a2 * ly2L;
          lx2L = lx1L; lx1L = fhL; ly2L = ly1L; ly1L = flL;
          const fhR = hpf.b0 * tapR + hpf.b1 * hx1R + hpf.b2 * hx2R - hpf.a1 * hy1R - hpf.a2 * hy2R;
          hx2R = hx1R; hx1R = tapR; hy2R = hy1R; hy1R = fhR;
          const flR = lpf.b0 * fhR + lpf.b1 * lx1R + lpf.b2 * lx2R - lpf.a1 * ly1R - lpf.a2 * ly2R;
          lx2R = lx1R; lx1R = fhR; ly2R = ly1R; ly1R = flR;

          if (pingPong) {
            bufL[wIdx] = 0.5 * (inL + inR) + flR * fb;
            bufR[wIdx] = flL * fb;
          } else {
            bufL[wIdx] = inL + flL * fb;
            bufR[wIdx] = inR + flR * fb;
          }
          wIdx = (wIdx + 1) % maxDelay;
          const midW = 0.5 * (tapL + tapR);
          const sideW = 0.5 * (tapL - tapR) * widthFactor;
          L[i] = inL + (midW + sideW) * wetGain;
          if (R) R[i] = inR + (midW - sideW) * wetGain;
        }
      },
      reset() {
        bufL.fill(0);
        bufR.fill(0);
        wIdx = 0;
        t = 0;
        hx1L = hx2L = hy1L = hy2L = lx1L = lx2L = ly1L = ly2L = 0;
        hx1R = hx2R = hy1R = hy2R = lx1R = lx2R = ly1R = ly2R = 0;
      }
    };
  }

  function stereoWidthProcessor(params, sr) {
    let width, sideHpf;
    const st = bq();
    function setParams(p) {
      p = p || {};
      width = clamp(Number(p.widthPct ?? 100) / 100, 0, 1.6);
      const bassMonoHz = clamp(Number(p.bassMonoHz ?? 120), 20, 350);
      sideHpf = bassMonoHz > 22 ? Dsp.computeBiquadCoeffs("highpass", bassMonoHz, 0.7071, 0, sr) : null;
    }
    setParams(params);
    return {
      latency: 0,
      setParams,
      process(L, R, n) {
        if (!R) return;
        for (let i = 0; i < n; i += 1) {
          const mid = 0.5 * (L[i] + R[i]);
          let side = 0.5 * (L[i] - R[i]);
          if (sideHpf) {
            const hp = sideHpf.b0 * side + sideHpf.b1 * st.x1 + sideHpf.b2 * st.x2 - sideHpf.a1 * st.y1 - sideHpf.a2 * st.y2;
            st.x2 = st.x1; st.x1 = side; st.y2 = st.y1; st.y1 = hp;
            side = hp;
          }
          const scaled = side * width;
          L[i] = mid + scaled;
          R[i] = mid - scaled;
        }
      },
      reset() { Object.assign(st, bq()); }
    };
  }

  /**
   * Causal look-ahead true-peak limiter. The 4x inter-sample peak (BS.1770 polyphase) of every sample sets
   * the gain it needs; that gain is released exponentially, held as a minimum over the look-ahead window
   * and averaged over it, so the gain glides down before a peak arrives and is at or below the required
   * value when the (delayed) peak is output. Latency: look-ahead + 6 samples (the detector's reach).
   */
  function limiterProcessor(params, sr) {
    const PH = Dsp.BS1770_PHASES;
    const DET = 6;
    let ceilLin, driveGain, look, relCoeff, safeCeil, latency;
    let histL, histR, hmask, hpos, n;
    let dqIdx, dqVal, dqHead, dqTail, box, boxPos, boxSum, rel;
    const meter = { grDb: 0 };
    function alloc() {
      let size = 64;
      while (size < latency + 16) size <<= 1;
      histL = new Float64Array(size);
      histR = new Float64Array(size);
      hmask = size - 1;
      hpos = 0;
      n = 0;
      dqIdx = new Float64Array(look + 4);
      dqVal = new Float64Array(look + 4);
      dqHead = 0;
      dqTail = 0;
      box = new Float64Array(look).fill(1);
      boxPos = 0;
      boxSum = look;
      rel = 1;
    }
    function setParams(p, keepState) {
      p = p || {};
      const ceilingDb = clamp(Number(p.ceilingDb ?? -1.0), -12, 0);
      const thresholdDb = Number(p.thresholdDb ?? ceilingDb);
      const lookaheadMs = clamp(Number(p.lookaheadMs ?? 2.5), 0.5, 10);
      const releaseMs = clamp(Number(p.releaseMs ?? 80), 10, 500);
      ceilLin = dbToGain(ceilingDb);
      safeCeil = ceilLin * 0.96;
      driveGain = thresholdDb < ceilingDb ? dbToGain(ceilingDb - thresholdDb) : 1;
      relCoeff = Math.exp(-1 / Math.max(1, (sr * releaseMs) / 1000));
      const nextLook = Math.max(1, Math.round((sr * lookaheadMs) / 1000));
      if (!keepState || nextLook !== look) {
        look = nextLook;
        latency = look + DET;
        alloc();
      }
    }
    setParams(params, false);
    const cap = () => dqIdx.length;
    return {
      get latency() { return latency; },
      meter,
      setParams: (p) => setParams(p, true),
      process(L, R, count) {
        let minGain = 1;
        for (let i = 0; i < count; i += 1) {
          histL[hpos] = L[i];
          histR[hpos] = R ? R[i] : 0;
          // required gain for sample c = n - DET (needs samples c-5 .. c+6 = n-11 .. n)
          let pk = Math.abs(histL[(hpos - DET) & hmask]);
          if (R) pk = Math.max(pk, Math.abs(histR[(hpos - DET) & hmask]));
          for (let ph = 0; ph < 4; ph += 1) {
            const kk = PH[ph];
            let aL = 0;
            let aR = 0;
            for (let t = 0; t < 12; t += 1) {
              const idx = (hpos - 11 + t) & hmask;
              aL += histL[idx] * kk[t];
              if (R) aR += histR[idx] * kk[t];
            }
            aL = Math.abs(aL);
            if (aL > pk) pk = aL;
            if (R) {
              aR = Math.abs(aR);
              if (aR > pk) pk = aR;
            }
          }
          pk *= driveGain;
          const req = pk > safeCeil ? safeCeil / pk : 1;
          rel = req < rel ? req : relCoeff * rel + (1 - relCoeff) * req;
          // sliding minimum of `rel` over the last look+1 values (monotonic queue)
          while (dqTail !== dqHead && dqVal[(dqTail - 1 + cap()) % cap()] >= rel) dqTail = (dqTail - 1 + cap()) % cap();
          dqIdx[dqTail] = n;
          dqVal[dqTail] = rel;
          dqTail = (dqTail + 1) % cap();
          while (dqIdx[dqHead] < n - look) dqHead = (dqHead + 1) % cap();
          const m = dqVal[dqHead];
          boxSum += m - box[boxPos];
          box[boxPos] = m;
          boxPos = (boxPos + 1) % look;
          const g = Math.min(1, boxSum / look);
          if (g < minGain) minGain = g;
          const outIdx = (hpos - latency) & hmask;
          L[i] = histL[outIdx] * driveGain * g;
          if (R) R[i] = histR[outIdx] * driveGain * g;
          hpos = (hpos + 1) & hmask;
          n += 1;
        }
        meter.grDb = gainToDb(minGain);
      },
      reset() { alloc(); }
    };
  }

  function consoleDynamicsProcessor(params, sr) {
    let engine = Dsp.createStripDynamicsProcessor(sr, params || {});
    let inL = null, inR = null, outL = null, outR = null;
    let p = params || {};
    const meter = { grDb: 0 };
    return {
      get latency() { return engine.getLatencySamples(); },
      meter,
      setParams(next) { p = next || {}; engine.setParams(p); },
      process(L, R, n) {
        if (!inL || inL.length < n) {
          inL = new Float32Array(n); inR = new Float32Array(n); outL = new Float32Array(n); outR = new Float32Array(n);
        }
        inL.set(L.subarray(0, n));
        if (R) inR.set(R.subarray(0, n));
        // 128-frame blocks, like the live AudioWorklet (bit-identical to the console)
        for (let off = 0; off < n; off += 128) {
          const len = Math.min(128, n - off);
          const m = engine.process(
            inL.subarray(off, off + len),
            (R ? inR : inL).subarray(off, off + len),
            outL.subarray(off, off + len),
            (R ? outR : outL).subarray(off, off + len),
            len
          );
          if (m) meter.grDb = Math.min(m.compGrDb || 0, m.limiterGrDb || 0);
        }
        L.set(outL.subarray(0, n));
        if (R) R.set(outR.subarray(0, n));
      },
      reset() { engine = Dsp.createStripDynamicsProcessor(sr, p); }
    };
  }

  /**
   * Loudness leveler: rides the gain slowly towards a target loudness. Loudness is measured like BS.1770
   * (K-weighted, 400 ms blocks every 100 ms, averaged over the last `windowSec`), gated so silence, room
   * noise and the gaps between bhajans neither count nor get turned up. The gain moves at most
   * `riseDbPerSec` up and `fallDbPerSec` down, so it never pumps; a limiter after it catches peaks.
   */
  const LEVELER_DEFAULTS = { targetLufs: -16, maxBoostDb: 12, maxCutDb: 12, windowSec: 3, gateLufs: -45, riseDbPerSec: 1.5, fallDbPerSec: 4, enabled: 1 };

  function loudnessLevelerProcessor(params, sr) {
    const kw = Dsp.getKWeightingBiquads(sr);
    const kwStages = [kw.stage1, kw.stage2];
    const stL = kwStages.map(bq);
    const stR = kwStages.map(bq);
    const hop = Math.round(sr * 0.1);
    let p = Object.assign({}, LEVELER_DEFAULTS, params || {});
    let hopFill = 0;
    let hopEnergy = 0;
    let hops = [];
    let gainDb = 0;
    let currentLufs = -Infinity;
    let stepUp = 0;
    let stepDown = 0;
    let targetGainDb = 0;
    const meter = { grDb: 0, lufs: -Infinity, gainDb: 0 };
    function setParams(next) {
      p = Object.assign({}, LEVELER_DEFAULTS, next || {});
      stepUp = Math.max(0.01, Number(p.riseDbPerSec)) / sr;
      stepDown = Math.max(0.01, Number(p.fallDbPerSec)) / sr;
    }
    setParams(params);
    function kWeighted(x, states) {
      let v = x;
      for (let s = 0; s < kwStages.length; s += 1) {
        const c = kwStages[s];
        const st = states[s];
        const y = c.b0 * v + c.b1 * st.x1 + c.b2 * st.x2 - c.a1 * st.y1 - c.a2 * st.y2;
        st.x2 = st.x1; st.x1 = v; st.y2 = st.y1; st.y1 = y;
        v = y;
      }
      return v;
    }
    function onHop() {
      hops.push(hopEnergy / hop);
      const keep = Math.max(4, Math.round(Number(p.windowSec) * 10));
      if (hops.length > keep) hops.shift();
      hopEnergy = 0;
      hopFill = 0;
      if (hops.length < 4) return;
      // momentary loudness of the newest 400 ms decides whether the programme is present at all
      let mom = 0;
      for (let i = hops.length - 4; i < hops.length; i += 1) mom += hops[i];
      const momLufs = -0.691 + 10 * Math.log10(Math.max(1e-12, mom / 4));
      if (momLufs < Number(p.gateLufs)) return; // gated: hold the gain where it is
      let sum = 0;
      let count = 0;
      const gateEnergy = Math.pow(10, (Number(p.gateLufs) + 0.691) / 10);
      for (let i = 0; i < hops.length; i += 1) {
        if (hops[i] >= gateEnergy) { sum += hops[i]; count += 1; }
      }
      if (!count) return;
      currentLufs = -0.691 + 10 * Math.log10(sum / count);
      targetGainDb = clamp(Number(p.targetLufs) - currentLufs, -Math.abs(Number(p.maxCutDb)), Math.abs(Number(p.maxBoostDb)));
    }
    return {
      latency: 0,
      meter,
      setParams,
      process(L, R, n) {
        const on = Number(p.enabled) !== 0;
        if (!on) {
          // Switched off: glide back to unity, then get out of the way.
          targetGainDb = 0;
          if (gainDb === 0) { meter.gainDb = 0; meter.grDb = 0; return; }
        }
        for (let i = 0; i < n; i += 1) {
          const l = L[i];
          const r = R ? R[i] : l;
          if (on) {
            const kl = kWeighted(l, stL);
            const kr = R ? kWeighted(r, stR) : kl;
            hopEnergy += kl * kl + (R ? kr * kr : kl * kl);
            hopFill += 1;
            if (hopFill === hop) onHop();
          }
          if (gainDb < targetGainDb) gainDb = Math.min(targetGainDb, gainDb + stepUp);
          else if (gainDb > targetGainDb) gainDb = Math.max(targetGainDb, gainDb - stepDown);
          const g = Math.pow(10, gainDb / 20);
          L[i] = l * g;
          if (R) R[i] = r * g;
        }
        meter.lufs = currentLufs;
        meter.gainDb = gainDb;
        meter.grDb = Math.min(0, gainDb);
      },
      reset() {
        stL.forEach((s) => Object.assign(s, bq()));
        stR.forEach((s) => Object.assign(s, bq()));
        hops = [];
        hopFill = 0;
        hopEnergy = 0;
        gainDb = 0;
        targetGainDb = 0;
        currentLufs = -Infinity;
      }
    };
  }

  function passthroughProcessor() {
    return { latency: 0, process() { }, setParams() { }, reset() { } };
  }

  const FACTORIES = {
    eq: eqProcessor,
    filter: filterProcessor,
    compressor: compressorProcessor,
    gate: gateProcessor,
    deesser: deesserProcessor,
    reverb: reverbProcessor,
    delay: delayProcessor,
    saturation: saturationProcessor,
    stereo_width: stereoWidthProcessor,
    limiter: limiterProcessor,
    console_eq: consoleEqProcessor,
    console_dynamics: consoleDynamicsProcessor,
    loudness_leveler: loudnessLevelerProcessor
  };

  // Effects that can listen to another insert instead of their own input.
  const SIDECHAIN_TYPES = ["compressor", "gate"];
  // Effects rendered outside the browser (VST3 in the local bridge): the mixer replaces their section of
  // the chain with pre-rendered audio; here they pass audio through.
  const EXTERNAL_TYPES = ["vst3"];

  function createProcessor(type, params, sampleRate) {
    const make = FACTORIES[type] || passthroughProcessor;
    return make(params || {}, Number(sampleRate) || 48000);
  }

  function slotLatency(slot, sampleRate) {
    if (!slot || slot.enabled === false) return 0;
    const p = slot.params || {};
    const sr = Number(sampleRate) || 48000;
    if (slot.type === "eq") return Number(p.linearPhase) === 1 ? 256 : 0;
    if (slot.type === "saturation") return Number(p.hq) === 1 ? 32 : 0;
    if (slot.type === "limiter") {
      return Math.max(1, Math.round((sr * clamp(Number(p.lookaheadMs ?? 2.5), 0.5, 10)) / 1000)) + 6;
    }
    if (slot.type === "console_dynamics") return Dsp.stripLatencySamples(p, sr);
    if (slot.type === "vst3") return Math.max(0, Math.round(Number(p.latencySamples) || 0));
    return 0;
  }

  function slotTailSeconds(slot) {
    if (!slot || slot.enabled === false) return 0;
    return Dsp.computeRackTailSeconds([{ fxRack: [slot] }], null);
  }

  /**
   * A rack slot: the processor plus its enable switch and wet/dry mix (the dry path is delayed by the
   * processor's latency so the blend stays phase-aligned).
   */
  function createSlotProcessor(slot, sampleRate) {
    const sr = Number(sampleRate) || 48000;
    const proc = createProcessor(slot.type, slot.params, sr);
    let wet = clamp(Number(slot.wetDry ?? 100) / 100, 0, 1);
    let dryL = null, dryR = null, ringL = null, ringR = null, ringPos = 0;
    function ensureDry(n) {
      if (!dryL || dryL.length < n) { dryL = new Float64Array(n); dryR = new Float64Array(n); }
      const lat = proc.latency;
      if (lat > 0 && (!ringL || ringL.length !== lat)) { ringL = new Float64Array(lat); ringR = new Float64Array(lat); ringPos = 0; }
    }
    return {
      id: slot.id,
      type: slot.type,
      sidechain: SIDECHAIN_TYPES.includes(slot.type),
      get latency() { return proc.latency; },
      get meter() { return proc.meter || null; },
      update(nextSlot) {
        wet = clamp(Number(nextSlot.wetDry ?? 100) / 100, 0, 1);
        proc.setParams(nextSlot.params || {});
      },
      setParams(params) { proc.setParams(params || {}); },
      setWet(pct) { wet = clamp(Number(pct) / 100, 0, 1); },
      process(L, R, n, key) {
        if (wet >= 0.999) { proc.process(L, R, n, key || null); return; }
        ensureDry(n);
        const lat = proc.latency;
        for (let i = 0; i < n; i += 1) {
          if (lat > 0) {
            dryL[i] = ringL[ringPos];
            ringL[ringPos] = L[i];
            if (R) { dryR[i] = ringR[ringPos]; ringR[ringPos] = R[i]; }
            ringPos = (ringPos + 1) % lat;
          } else {
            dryL[i] = L[i];
            if (R) dryR[i] = R[i];
          }
        }
        proc.process(L, R, n, key || null);
        for (let i = 0; i < n; i += 1) {
          L[i] = dryL[i] * (1 - wet) + L[i] * wet;
          if (R) R[i] = dryR[i] * (1 - wet) + R[i] * wet;
        }
      },
      reset() {
        proc.reset();
        if (ringL) { ringL.fill(0); ringR.fill(0); ringPos = 0; }
      }
    };
  }

  // Whole-buffer helper with the same shape as Dsp.processFxSlotOffline (used by tests and tools).
  function processSlotOffline(left, right, slot, sampleRate, blockSize) {
    const L = new Float32Array(left);
    const R = right ? new Float32Array(right) : null;
    if (!slot || slot.enabled === false) return { left: L, right: R, latency: 0 };
    const proc = createSlotProcessor(slot, sampleRate);
    const bs = blockSize || L.length;
    for (let off = 0; off < L.length; off += bs) {
      const len = Math.min(bs, L.length - off);
      proc.process(L.subarray(off, off + len), R ? R.subarray(off, off + len) : null, len, null);
    }
    return { left: L, right: R, latency: proc.latency };
  }

  return {
    LEVELER_DEFAULTS,
    SIDECHAIN_TYPES,
    EXTERNAL_TYPES,
    getFft,
    createConvolver,
    createStereoConvolver,
    createProcessor,
    createSlotProcessor,
    processSlotOffline,
    slotLatency,
    slotTailSeconds,
    types: () => Object.keys(FACTORIES)
  };
});
