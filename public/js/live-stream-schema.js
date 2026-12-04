/**
 * The live console settings' versioned format, shared by the browser and the server (UMD): presets (DB), the
 * console state, and the copy saved with each recording on the SSD. Every reader runs migrateStudioConfig, so
 * settings saved by older versions keep loading as the format evolves, and malformed values (NaN, strings,
 * out-of-range numbers) never reach the DSP.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStreamSchema = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  /* ------------------------------------------------------------------ helpers */

  function isBlank(v) {
    return v === undefined || v === null || v === "";
  }

  // Missing -> default; non-finite -> default; otherwise clamped to [min, max].
  function num(v, def, min, max) {
    if (isBlank(v)) return def;
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, n));
  }

  // Default-false flag ("false"/"0" strings from forms count as false).
  function flag(v) {
    return v === true || v === 1 || v === "1" || v === "true";
  }

  // Default-true flag: only an explicit false turns it off.
  function flagDefaultOn(v) {
    return !(v === false || v === 0 || v === "0" || v === "false");
  }

  function isPlainObject(v) {
    return Boolean(v) && typeof v === "object" && !Array.isArray(v);
  }

  /* --------------------------------------------------- live console settings */

  // v1 = configs saved before schemaVersion existed. v2 adds versioning + validation.
  const STUDIO_CONFIG_VERSION = 2;
  // Presets are small; anything larger is not a console configuration.
  const STUDIO_CONFIG_MAX_BYTES = 32 * 1024;

  const ROUTE_SPEC_PATTERN = /^(none|off|-1|stereo(:\d{1,3}){0,2}|\d{1,3})$/i;

  // [vocal default, instrument default, min, max]. Bounds are generous safety limits for the DSP,
  // wider than any console control, so legitimate settings are never altered.
  const CHANNEL_NUMBERS = {
    gain: [112, 100, 0, 400],
    trimDb: [0, 0, -36, 36],
    pan: [0, 0, -100, 100],
    hpf: [85, 45, 10, 1000],
    lpf: [20000, 20000, 500, 24000],
    low: [0.5, 1.5, -24, 24],
    mid: [2.5, 0, -24, 24],
    midFreq: [3200, 450, 20, 20000],
    midQ: [1.1, 1.0, 0.1, 16],
    high: [1.5, -1.0, -24, 24],
    compThreshDb: [-18, -16, -100, 0],
    compRatio: [3.5, 2.5, 1, 100],
    compAttackMs: [8, 14, 0.1, 5000],
    compReleaseMs: [160, 180, 1, 10000],
    compMakeupDb: [1.5, 0.5, -24, 36],
    gateThreshDb: [-50, -54, -120, 0],
    gateRangeDb: [-14, -12, -120, 0],
    gateHoldMs: [90, 140, 0, 10000],
    reverbSend: [100, 65, 0, 200]
  };
  const VOCAL_ONLY_NUMBERS = {
    deesser: [2.5, 0, 30],
    deessFreq: [6500, 1000, 20000],
    deessQ: [3.2, 0.1, 16],
    deessThreshDb: [-26, -100, 0]
  };
  const REVERB_NUMBERS = {
    wet: [14, 0, 100],
    decay: [1.4, 0.05, 20],
    preDelayMs: [20, 0, 1000],
    toneHz: [7600, 200, 24000],
    roomSize: [62, 0, 100],
    stereoWidth: [110, 0, 200]
  };
  const MASTER_NUMBERS = {
    b80: [0.5, -24, 24],
    b250: [-1.5, -24, 24],
    b1k: [0, -24, 24],
    b3k5: [1.5, -24, 24],
    b10k: [1.0, -24, 24],
    gain: [100, 0, 400],
    // Live loudness target (the leveler on the master bus)
    loudnessTargetLufs: [-16, -24, -10]
  };

  function normalizeChannel(src, isVocal) {
    const c = isPlainObject(src) ? src : {};
    const out = {};
    Object.keys(CHANNEL_NUMBERS).forEach((k) => {
      const [vDef, iDef, min, max] = CHANNEL_NUMBERS[k];
      out[k] = num(c[k], isVocal ? vDef : iDef, min, max);
    });
    out.polarity = flag(c.polarity);
    out.mute = flag(c.mute);
    out.eqBypass = flag(c.eqBypass);
    out.hpfSlope = Number(c.hpfSlope) === 24 ? 24 : 12;
    // Vocal compressor is on unless explicitly off; the instrument compressor is off unless enabled.
    out.comp = isVocal ? flagDefaultOn(c.comp) : flag(c.comp);
    out.compPeakMode = flag(c.compPeakMode);
    out.gate = flag(c.gate);
    out.preFaderSend = flag(c.preFaderSend);
    if (isVocal) {
      Object.keys(VOCAL_ONLY_NUMBERS).forEach((k) => {
        const [def, min, max] = VOCAL_ONLY_NUMBERS[k];
        out[k] = num(c[k], def, min, max);
      });
      out.deessWideband = flag(c.deessWideband);
    }
    return out;
  }

  function normalizeRoute(spec, fallback) {
    if (isBlank(spec)) return fallback;
    const s = String(spec).trim();
    return ROUTE_SPEC_PATTERN.test(s) ? s : fallback;
  }

  // Current-version normalization (structure + defaults match the console's state shape).
  function sanitizeStudioConfig(raw) {
    const src = isPlainObject(raw) ? raw : {};
    const swap = flag(src.swapChannels);
    const rev = isPlainObject(src.reverb) ? src.reverb : {};
    const mst = isPlainObject(src.master) ? src.master : {};

    const reverb = {
      preset: typeof rev.preset === "string" && /^[a-z0-9_-]{1,48}$/i.test(rev.preset) ? rev.preset : "medium_prayer_hall"
    };
    Object.keys(REVERB_NUMBERS).forEach((k) => {
      const [def, min, max] = REVERB_NUMBERS[k];
      reverb[k] = num(rev[k], def, min, max);
    });

    const master = {};
    Object.keys(MASTER_NUMBERS).forEach((k) => {
      const [def, min, max] = MASTER_NUMBERS[k];
      master[k] = num(mst[k], def, min, max);
    });
    master.glueComp = flagDefaultOn(mst.glueComp);
    master.limiter = flagDefaultOn(mst.limiter);
    master.loudnessLeveler = flagDefaultOn(mst.loudnessLeveler);
    master.bypass = flag(mst.bypass);

    return {
      schemaVersion: STUDIO_CONFIG_VERSION,
      mode: src.mode === "stereo" ? "stereo" : "split",
      swapChannels: swap,
      ch1InputSource: normalizeRoute(src.ch1InputSource, swap ? "1" : "0"),
      ch2InputSource: normalizeRoute(src.ch2InputSource, swap ? "0" : "1"),
      inst: normalizeChannel(src.inst, false),
      vocal: normalizeChannel(src.vocal, true),
      reverb,
      master
    };
  }

  // Ordered upgrade steps: STUDIO_CONFIG_MIGRATIONS[n] upgrades a version-n config to n+1.
  const STUDIO_CONFIG_MIGRATIONS = {
    1: (c) => {
      // Unversioned configs routed channels with a single swap flag only.
      const out = Object.assign({}, c);
      const swap = flag(out.swapChannels);
      if (isBlank(out.ch1InputSource)) out.ch1InputSource = swap ? "1" : "0";
      if (isBlank(out.ch2InputSource)) out.ch2InputSource = swap ? "0" : "1";
      return out;
    }
  };

  function versionOf(raw) {
    if (!isPlainObject(raw) || isBlank(raw.schemaVersion)) return 1;
    const v = Math.floor(Number(String(raw.schemaVersion).split(".")[0]));
    return Number.isFinite(v) && v >= 1 ? v : 1;
  }

  function migrateStudioConfig(raw) {
    const src = isPlainObject(raw) ? raw : {};
    const fromVersion = versionOf(src);
    let cur = src;
    for (let v = fromVersion; v < STUDIO_CONFIG_VERSION; v += 1) {
      if (STUDIO_CONFIG_MIGRATIONS[v]) cur = STUDIO_CONFIG_MIGRATIONS[v](cur);
    }
    return {
      config: sanitizeStudioConfig(cur),
      fromVersion,
      migrated: fromVersion < STUDIO_CONFIG_VERSION,
      newerThanSupported: fromVersion > STUDIO_CONFIG_VERSION
    };
  }

  function normalizeStudioConfig(raw) {
    return migrateStudioConfig(raw).config;
  }

  function newerVersionMessage(kind, version) {
    return `This ${kind} was saved by a newer version of Bhajan Planner Studio (format v${version}). ` +
      "Update the app to open it; it has not been changed.";
  }

  return {
    STUDIO_CONFIG_VERSION,
    STUDIO_CONFIG_MAX_BYTES,
    normalizeStudioConfig,
    migrateStudioConfig,
    newerVersionMessage
  };
});
