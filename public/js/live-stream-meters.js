/**
 * Meter maths for the live console (DOM-free): block peak/RMS, meter scaling, gain-reduction scaling
 * and short-term loudness (EBU R128 3 s window) from the capture worklet's K-weighted telemetry.
 * The UI only maps these numbers to bars and labels.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStudioMeters = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const FLOOR_DB = -60;
  const METER_RANGE_DB = 54;
  const CLIP_LEVEL = 0.96;
  const GR_RANGE_DB = 18;
  // The capture worklet reports K-weighted mean square about every 100 ms; 31 blocks ~= 3 s short-term.
  const SHORT_TERM_BLOCKS = 31;

  function toDb(lin) {
    return lin > 0.00001 ? 20 * Math.log10(lin) : FLOOR_DB;
  }

  // Peak / RMS of one block of time-domain samples.
  function measureBlock(samples) {
    let peak = 0;
    let sumSq = 0;
    const n = samples ? samples.length : 0;
    for (let i = 0; i < n; i++) {
      const s = samples[i];
      const a = Math.abs(s);
      if (a > peak) peak = a;
      sumSq += s * s;
    }
    const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
    return { peak, rms, peakDb: toDb(peak), rmsDb: toDb(rms), clipping: peak >= CLIP_LEVEL };
  }

  // Bar fill 0..100 % for a level in dBFS (-54 dB .. 0 dB).
  function meterPercent(db) {
    return Math.max(0, Math.min(100, ((db + METER_RANGE_DB) / METER_RANGE_DB) * 100));
  }

  function formatMeterDb(db) {
    return db <= FLOOR_DB + 0.5 ? "-∞ dB" : `${db.toFixed(1)} dB`;
  }

  // Gain reduction is shown as a non-positive dB value and a 0..100 % bar over 18 dB.
  function clampGainReduction(grDb) {
    return Math.min(0, Number(grDb) || 0);
  }

  function gainReductionPercent(grDb) {
    return Math.max(0, Math.min(100, (Math.abs(clampGainReduction(grDb)) / GR_RANGE_DB) * 100));
  }

  // Master telemetry from the capture worklet -> peaks, true peak and short-term loudness (LUFS).
  function createMasterMeter(windowBlocks = SHORT_TERM_BLOCKS) {
    const state = {
      peakL: 0,
      peakR: 0,
      rmsL: 0,
      rmsR: 0,
      truePeak: 0,
      shortTermLufs: -Infinity,
      kwRing: []
    };

    function ingest(msg) {
      state.peakL = msg.peakL || 0;
      state.peakR = msg.peakR || 0;
      state.rmsL = msg.rmsL || 0;
      state.rmsR = msg.rmsR || 0;
      state.truePeak = msg.truePeak || 0;
      state.kwRing.push(msg.kwMeanSq || 0);
      if (state.kwRing.length > windowBlocks) state.kwRing.shift();
      let kwAvg = 0;
      for (let k = 0; k < state.kwRing.length; k++) kwAvg += state.kwRing[k];
      kwAvg /= Math.max(1, state.kwRing.length);
      state.shortTermLufs = kwAvg > 1e-12 ? -0.691 + 10 * Math.log10(kwAvg) : -Infinity;
      return state;
    }

    function reset() {
      state.kwRing = [];
      state.shortTermLufs = -Infinity;
    }

    return { state, ingest, reset };
  }

  return {
    FLOOR_DB,
    CLIP_LEVEL,
    toDb,
    measureBlock,
    meterPercent,
    formatMeterDb,
    clampGainReduction,
    gainReductionPercent,
    createMasterMeter
  };
});
