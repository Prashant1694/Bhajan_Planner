/**
 * Versioned storage formats for the studio, shared by the browser and the server (UMD):
 *   - Live console settings: presets (DB), the console state, and copies embedded in project manifests.
 *   - DAW project manifests: StudioProject rows (DB) and project.json on the SSD.
 * Every reader runs migrateStudioConfig / migrateDawProject, so data saved by older versions keeps loading
 * as the format evolves, and malformed values (NaN, strings, out-of-range numbers) never reach the DSP.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./live-stream-dsp"));
  } else {
    root.LiveStreamSchema = factory(root.LiveStreamDsp);
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function (Dsp) {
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

  /* -------------------------------------------------------- DAW project files */

  // v1 = unversioned, v2 = schemaVersion "2.0", v3 = validated FX racks + embedded console config.
  const DAW_PROJECT_VERSION = 4;

  // Repairs one FX slot. Unknown plugin types are dropped (and reported) because they cannot be
  // processed; known params with bad values fall back to the plugin default. Extra fields are kept.
  function sanitizeFxSlot(slot, dropped) {
    if (!isPlainObject(slot)) return null;
    const def = Dsp && Dsp.FX_CATALOG ? Dsp.FX_CATALOG[slot.type] : null;
    if (!def) {
      dropped.push(String(slot.name || slot.type || "unknown plugin"));
      return null;
    }
    const srcParams = isPlainObject(slot.params) ? slot.params : {};
    const params = Object.assign({}, srcParams);
    Object.keys(def.defaultParams).forEach((k) => {
      const d = def.defaultParams[k];
      const n = Number(srcParams[k]);
      params[k] = isBlank(srcParams[k]) || !Number.isFinite(n) ? d : n;
    });
    return Object.assign({}, slot, {
      type: def.type,
      name: typeof slot.name === "string" && slot.name ? slot.name : def.name,
      enabled: slot.enabled !== false,
      wetDry: num(slot.wetDry, 100, 0, 100),
      params
    });
  }

  function sanitizeTrack(track, dropped) {
    if (!isPlainObject(track)) return null;
    const out = Object.assign({}, track);
    if (!isBlank(track.gain)) out.gain = num(track.gain, 100, 0, 400);
    if (!isBlank(track.pan)) out.pan = num(track.pan, 0, -100, 100);
    if (Array.isArray(track.fxRack)) {
      out.fxRack = track.fxRack.map((s) => sanitizeFxSlot(s, dropped)).filter(Boolean);
    }
    return sanitizeStrip(out);
  }

  const DAW_PROJECT_MIGRATIONS = {
    // 1 -> 2: unversioned manifests had the same layout; only the version marker is added.
    1: (m) => Object.assign({}, m),
    // 2 -> 3: FX racks are validated below; console settings embedded by the recorder are versioned.
    2: (m) => Object.assign({}, m),
    // 3 -> 4: mixer routing (buses, sends, output routing, post-fader strip) and automation clips. A v3
    // project has none of these; every track keeps playing straight into the master, as before.
    3: (m) => Object.assign({}, m, {
      buses: Array.isArray(m.buses) ? m.buses : [],
      automationClips: Array.isArray(m.automationClips) ? m.automationClips : []
    })
  };

  function sanitizeStrip(out) {
    if (!isBlank(out.faderDb)) out.faderDb = num(out.faderDb, 0, -96, 12);
    if (!isBlank(out.postPan)) out.postPan = num(out.postPan, 0, -100, 100);
    if (!isBlank(out.stereoSeparation)) out.stereoSeparation = num(out.stereoSeparation, 0, -100, 100);
    if (Array.isArray(out.sends)) {
      out.sends = out.sends
        .filter((s) => isPlainObject(s) && typeof s.to === "string" && s.to)
        .map((s) => Object.assign({}, s, { levelDb: num(s.levelDb, -6, -96, 12), enabled: s.enabled !== false }));
    }
    return out;
  }

  function sanitizeAutomationClip(clip) {
    if (!isPlainObject(clip) || !isPlainObject(clip.target)) return null;
    if (typeof clip.target.ownerId !== "string" || typeof clip.target.param !== "string") return null;
    const points = (Array.isArray(clip.points) ? clip.points : [])
      .filter((p) => isPlainObject(p) && Number.isFinite(Number(p.t)) && Number.isFinite(Number(p.v)))
      .map((p) => Object.assign({}, p, { t: Math.max(0, Number(p.t)), v: Number(p.v) }))
      .sort((a, b) => a.t - b.t);
    return Object.assign({}, clip, { enabled: clip.enabled !== false, points });
  }

  function dawVersionOf(manifest) {
    if (!isPlainObject(manifest) || isBlank(manifest.schemaVersion)) return 1;
    return versionOf(manifest);
  }

  function migrateDawProject(manifest) {
    if (!isPlainObject(manifest)) {
      return { manifest: null, fromVersion: 0, migrated: false, newerThanSupported: false, droppedPlugins: [] };
    }
    const fromVersion = dawVersionOf(manifest);
    if (fromVersion > DAW_PROJECT_VERSION) {
      return { manifest, fromVersion, migrated: false, newerThanSupported: true, droppedPlugins: [] };
    }
    let cur = manifest;
    for (let v = fromVersion; v < DAW_PROJECT_VERSION; v += 1) {
      if (DAW_PROJECT_MIGRATIONS[v]) cur = DAW_PROJECT_MIGRATIONS[v](cur);
    }
    // Validation runs on every load (also for current-version files), so damaged data is repaired.
    const dropped = [];
    const out = Object.assign({}, cur, { schemaVersion: DAW_PROJECT_VERSION });
    if (Array.isArray(cur.tracks)) out.tracks = cur.tracks.map((t) => sanitizeTrack(t, dropped)).filter(Boolean);
    if (isPlainObject(cur.masterTrack)) out.masterTrack = sanitizeTrack(cur.masterTrack, dropped);
    out.buses = (Array.isArray(cur.buses) ? cur.buses : []).map((b) => sanitizeTrack(b, dropped)).filter(Boolean);
    out.automationClips = (Array.isArray(cur.automationClips) ? cur.automationClips : []).map(sanitizeAutomationClip).filter(Boolean);
    if (isPlainObject(cur.activeFxConfig)) out.activeFxConfig = normalizeStudioConfig(cur.activeFxConfig);
    if (fromVersion < DAW_PROJECT_VERSION) out.migratedFromVersion = fromVersion;
    return {
      manifest: out,
      fromVersion,
      migrated: fromVersion < DAW_PROJECT_VERSION,
      newerThanSupported: false,
      droppedPlugins: dropped
    };
  }

  function newerVersionMessage(kind, version) {
    return `This ${kind} was saved by a newer version of Bhajan Planner Studio (format v${version}). ` +
      "Update the app to open it; it has not been changed.";
  }

  return {
    STUDIO_CONFIG_VERSION,
    STUDIO_CONFIG_MAX_BYTES,
    DAW_PROJECT_VERSION,
    normalizeStudioConfig,
    migrateStudioConfig,
    migrateDawProject,
    sanitizeFxSlot,
    newerVersionMessage
  };
});
