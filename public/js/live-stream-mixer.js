/**
 * Mixer model: routing, sends, sidechain, the post-fader strip, automation clips and plugin delay
 * compensation. Pure data and maths (no audio, no DOM); the mix engine (live-stream-mix-engine.js) runs
 * what this describes.
 *
 * A "strip" is anything with a channel: a track, a bus, or the master. Signal flow of one strip:
 *
 *   input -> polarity -> gain % / mute / solo -> pan -> FX rack (up to 10 slots) -> stereo separation
 *         -> post pan -> fader dB -> output (a bus, the master, or nowhere) and sends
 *
 * Tracks take their input from clips; buses and the master take what is routed into them. A compressor or
 * gate slot can listen to another strip instead of its own signal (`slot.sidechainFrom`).
 *
 * Fields added to tracks/buses in project format 4 (all optional, defaults in STRIP_DEFAULTS):
 *   outputTo          "master" | a bus id | "none"
 *   sends             [{ id, to, levelDb, pre, enabled }]
 *   faderDb, postPan, stereoSeparation
 * and on the project: `buses` (same shape as tracks, role "bus") and `automationClips`.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./live-stream-dsp"), require("./live-stream-fx-core"), require("./live-stream-daw-engine"));
  } else {
    root.LiveStreamMixer = factory(root.LiveStreamDsp, root.LiveStreamFxCore, root.LiveStreamDawEngine);
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function (Dsp, FxCore, Engine) {
  "use strict";

  const MAX_FX_SLOTS = 10;
  const MASTER_ID = "master";
  const STRIP_DEFAULTS = { outputTo: MASTER_ID, sends: [], faderDb: 0, postPan: 0, stereoSeparation: 0 };
  const BUS_COLORS = ["#0ea5e9", "#f59e0b", "#10b981", "#ef4444", "#8b5cf6", "#14b8a6"];
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  let idCounter = 1;
  const newId = (prefix) => `${prefix}-${Date.now().toString(36)}-${idCounter++}`;
  const pushUndo = (state, label) => { if (Engine && typeof Engine.pushUndo === "function") Engine.pushUndo(state, label); };

  // Strip parameters that automation clips can drive (slot parameters come from the FX catalog).
  const STRIP_PARAMS = {
    gain: { label: "Volume (%)", min: 0, max: 180, def: 100, unit: "%" },
    pan: { label: "Pan", min: -100, max: 100, def: 0, unit: "" },
    faderDb: { label: "Fader (dB)", min: -96, max: 12, def: 0, unit: " dB" },
    postPan: { label: "Post Pan", min: -100, max: 100, def: 0, unit: "" },
    stereoSeparation: { label: "Stereo Separation", min: -100, max: 100, def: 0, unit: "" },
    inputTrimDb: { label: "Input Trim (dB)", min: -24, max: 24, def: 0, unit: " dB", masterOnly: true }
  };

  // ---- strips ------------------------------------------------------------------------------------------

  function tracksOf(state) { return Array.isArray(state.tracks) ? state.tracks : []; }
  function busesOf(state) { return Array.isArray(state.buses) ? state.buses : []; }
  function listStrips(state) {
    const out = tracksOf(state).concat(busesOf(state));
    if (state.masterTrack) out.push(state.masterTrack);
    return out;
  }
  function getStrip(state, id) {
    if (id === MASTER_ID) return state.masterTrack || null;
    return tracksOf(state).find((t) => t.id === id) || busesOf(state).find((b) => b.id === id) || null;
  }
  function kindOf(state, id) {
    if (id === MASTER_ID) return "master";
    if (tracksOf(state).some((t) => t.id === id)) return "track";
    if (busesOf(state).some((b) => b.id === id)) return "bus";
    return null;
  }
  function outputOf(state, strip) {
    if (!strip || strip.id === MASTER_ID) return null;
    const to = strip.outputTo == null ? MASTER_ID : strip.outputTo;
    return to === "none" ? null : to;
  }
  function sendsOf(strip) { return Array.isArray(strip && strip.sends) ? strip.sends : []; }
  function enabledSlots(strip) { return (strip && Array.isArray(strip.fxRack) ? strip.fxRack : []).filter((s) => s && s.enabled !== false); }

  // ---- routing graph -----------------------------------------------------------------------------------

  /** Every connection in the project: { from, to, kind: "output" | "send" | "sidechain", sendId?, slotId? }. */
  function listEdges(state) {
    const edges = [];
    listStrips(state).forEach((strip) => {
      const out = outputOf(state, strip);
      if (out) edges.push({ from: strip.id, to: out, kind: "output" });
      if (strip.id !== MASTER_ID) {
        sendsOf(strip).forEach((s) => {
          if (s && s.enabled !== false && s.to) edges.push({ from: strip.id, to: s.to, kind: "send", sendId: s.id });
        });
      }
      enabledSlots(strip).forEach((slot) => {
        if (slot.sidechainFrom && FxCore.SIDECHAIN_TYPES.includes(slot.type)) {
          edges.push({ from: slot.sidechainFrom, to: strip.id, kind: "sidechain", slotId: slot.id });
        }
      });
    });
    return edges;
  }

  /** Processing order (sources first, master last), or null when the routing has a loop. */
  function topologicalOrder(state, edges) {
    const ids = listStrips(state).map((s) => s.id);
    const list = (edges || listEdges(state)).filter((e) => ids.includes(e.from) && ids.includes(e.to));
    const indegree = new Map(ids.map((id) => [id, 0]));
    list.forEach((e) => indegree.set(e.to, indegree.get(e.to) + 1));
    const ready = ids.filter((id) => indegree.get(id) === 0);
    const order = [];
    while (ready.length) {
      const id = ready.shift();
      order.push(id);
      list.forEach((e) => {
        if (e.from !== id) return;
        indegree.set(e.to, indegree.get(e.to) - 1);
        if (indegree.get(e.to) === 0) ready.push(e.to);
      });
    }
    return order.length === ids.length ? order : null;
  }

  function validateRouting(state) {
    const errors = [];
    const edges = listEdges(state);
    edges.forEach((e) => {
      const fromKind = kindOf(state, e.from);
      const toKind = kindOf(state, e.to);
      const what = e.kind === "sidechain" ? "sidechain" : e.kind;
      if (!fromKind) errors.push({ code: "unknown_source", edge: e, message: `The ${what} source "${e.from}" does not exist.` });
      if (!toKind) errors.push({ code: "unknown_destination", edge: e, message: `The ${what} destination "${e.to}" does not exist.` });
      if (e.from === e.to) errors.push({ code: "self_route", edge: e, message: `"${e.from}" is routed to itself.` });
      if (e.kind !== "sidechain" && toKind === "track") {
        errors.push({ code: "track_destination", edge: e, message: `Audio can only be routed to a bus or the master, not to track "${e.to}".` });
      }
      if (e.kind === "sidechain" && fromKind === "master") {
        errors.push({ code: "master_sidechain", edge: e, message: "The master cannot be a sidechain source." });
      }
    });
    listStrips(state).forEach((strip) => {
      if (enabledSlots(strip).length > MAX_FX_SLOTS) {
        errors.push({ code: "too_many_slots", stripId: strip.id, message: `"${strip.name || strip.id}" has more than ${MAX_FX_SLOTS} active effects.` });
      }
    });
    const order = errors.length ? null : topologicalOrder(state, edges);
    if (!errors.length && !order) errors.push({ code: "cycle", message: "The routing loops back on itself (feedback is not supported)." });
    return { ok: errors.length === 0, errors, order, edges };
  }

  /** Would connecting from -> to close a loop? (True when `to` already feeds `from`.) */
  function wouldCreateCycle(state, fromId, toId) {
    if (fromId === toId) return true;
    const edges = listEdges(state);
    const seen = new Set();
    const stack = [toId];
    while (stack.length) {
      const id = stack.pop();
      if (id === fromId) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      edges.forEach((e) => { if (e.from === id) stack.push(e.to); });
    }
    return false;
  }

  // ---- editing -----------------------------------------------------------------------------------------

  function createBus(options) {
    const o = options || {};
    return {
      id: o.id || newId("bus"),
      name: o.name || "Bus",
      color: o.color || BUS_COLORS[0],
      role: "bus",
      polarity: false,
      gain: 100,
      pan: 0,
      mute: false,
      solo: false,
      fxRack: [],
      automation: {},
      outputTo: MASTER_ID,
      sends: [],
      faderDb: 0,
      postPan: 0,
      stereoSeparation: 0
    };
  }

  function addBus(state, options) {
    pushUndo(state, "Add bus");
    if (!Array.isArray(state.buses)) state.buses = [];
    const o = options || {};
    const bus = createBus(Object.assign({ name: `Bus ${state.buses.length + 1}`, color: BUS_COLORS[state.buses.length % BUS_COLORS.length] }, o));
    state.buses.push(bus);
    return bus;
  }

  /** Removes a bus; anything that fed it goes to the master instead, its sends and sidechains are dropped. */
  function removeBus(state, busId) {
    if (!busesOf(state).some((b) => b.id === busId)) return false;
    pushUndo(state, "Remove bus");
    state.buses = state.buses.filter((b) => b.id !== busId);
    listStrips(state).forEach((strip) => {
      if (strip.outputTo === busId) strip.outputTo = MASTER_ID;
      if (Array.isArray(strip.sends)) strip.sends = strip.sends.filter((s) => s.to !== busId);
      (strip.fxRack || []).forEach((slot) => { if (slot.sidechainFrom === busId) delete slot.sidechainFrom; });
    });
    state.automationClips = (state.automationClips || []).filter((c) => !c.target || c.target.ownerId !== busId);
    return true;
  }

  function fail(code, message) { return { ok: false, code, message }; }

  function setOutput(state, stripId, destId) {
    const strip = getStrip(state, stripId);
    if (!strip || stripId === MASTER_ID) return fail("unknown_source", "That channel cannot be re-routed.");
    if (destId !== "none") {
      const kind = kindOf(state, destId);
      if (kind !== "bus" && kind !== "master") return fail("track_destination", "Route to a bus or the master.");
      if (wouldCreateCycle(state, stripId, destId)) return fail("cycle", "That routing would loop back on itself.");
    }
    pushUndo(state, "Change routing");
    strip.outputTo = destId;
    return { ok: true };
  }

  function addSend(state, stripId, destId, options) {
    const strip = getStrip(state, stripId);
    if (!strip || stripId === MASTER_ID) return fail("unknown_source", "Sends start from a track or a bus.");
    const kind = kindOf(state, destId);
    if (kind !== "bus" && kind !== "master") return fail("track_destination", "Send to a bus or the master.");
    if (wouldCreateCycle(state, stripId, destId)) return fail("cycle", "That send would loop back on itself.");
    pushUndo(state, "Add send");
    const o = options || {};
    const send = { id: newId("send"), to: destId, levelDb: clamp(Number(o.levelDb ?? -6), -96, 12), pre: Boolean(o.pre), enabled: true };
    if (!Array.isArray(strip.sends)) strip.sends = [];
    strip.sends.push(send);
    return { ok: true, send };
  }

  function updateSend(state, stripId, sendId, patch) {
    const strip = getStrip(state, stripId);
    const send = sendsOf(strip).find((s) => s.id === sendId);
    if (!send) return false;
    pushUndo(state, "Edit send");
    if (patch.levelDb != null) send.levelDb = clamp(Number(patch.levelDb), -96, 12);
    if (patch.pre != null) send.pre = Boolean(patch.pre);
    if (patch.enabled != null) send.enabled = Boolean(patch.enabled);
    return true;
  }

  function removeSend(state, stripId, sendId) {
    const strip = getStrip(state, stripId);
    if (!sendsOf(strip).some((s) => s.id === sendId)) return false;
    pushUndo(state, "Remove send");
    strip.sends = strip.sends.filter((s) => s.id !== sendId);
    return true;
  }

  /** Make a compressor/gate slot listen to another strip (`sourceId` null = its own signal again). */
  function setSidechain(state, stripId, slotId, sourceId) {
    const strip = getStrip(state, stripId);
    const slot = strip && (strip.fxRack || []).find((s) => s.id === slotId);
    if (!slot) return fail("unknown_slot", "Effect not found.");
    if (!sourceId) {
      pushUndo(state, "Clear sidechain");
      delete slot.sidechainFrom;
      return { ok: true };
    }
    if (!FxCore.SIDECHAIN_TYPES.includes(slot.type)) return fail("no_sidechain", "Only compressors and gates take a sidechain.");
    const kind = kindOf(state, sourceId);
    if (kind !== "track" && kind !== "bus") return fail("unknown_source", "Pick a track or a bus as the sidechain source.");
    if (wouldCreateCycle(state, sourceId, stripId)) return fail("cycle", "That sidechain would loop back on itself.");
    pushUndo(state, "Set sidechain");
    slot.sidechainFrom = sourceId;
    return { ok: true };
  }

  function setStrip(state, stripId, patch) {
    const strip = getStrip(state, stripId);
    if (!strip) return false;
    pushUndo(state, "Mixer change");
    if (patch.faderDb != null) strip.faderDb = clamp(Number(patch.faderDb), -96, 12);
    if (patch.postPan != null) strip.postPan = clamp(Number(patch.postPan), -100, 100);
    if (patch.stereoSeparation != null) strip.stereoSeparation = clamp(Number(patch.stereoSeparation), -100, 100);
    return true;
  }

  function canAddFx(strip) { return (strip && Array.isArray(strip.fxRack) ? strip.fxRack.length : 0) < MAX_FX_SLOTS; }

  // ---- mute / solo -------------------------------------------------------------------------------------

  /**
   * Which strips sound. Mute silences a strip. When anything is soloed, a track sounds only if it is soloed
   * or feeds a soloed bus; buses themselves stay open (an effect return keeps working for a soloed track).
   */
  function audibility(state) {
    const strips = listStrips(state);
    const anySolo = strips.some((s) => s.id !== MASTER_ID && Boolean(s.solo));
    const edges = listEdges(state).filter((e) => e.kind !== "sidechain");
    const soloedBuses = busesOf(state).filter((b) => b.solo).map((b) => b.id);
    const feedsSoloBus = (id) => {
      const seen = new Set();
      const stack = [id];
      while (stack.length) {
        const cur = stack.pop();
        if (seen.has(cur)) continue;
        seen.add(cur);
        if (cur !== id && soloedBuses.includes(cur)) return true;
        edges.forEach((e) => { if (e.from === cur) stack.push(e.to); });
      }
      return false;
    };
    const out = new Map();
    strips.forEach((s) => {
      if (s.id === MASTER_ID) { out.set(s.id, true); return; }
      if (s.mute) { out.set(s.id, false); return; }
      if (!anySolo || kindOf(state, s.id) === "bus") { out.set(s.id, true); return; }
      out.set(s.id, Boolean(s.solo) || feedsSoloBus(s.id));
    });
    return out;
  }

  // ---- plugin delay compensation -----------------------------------------------------------------------

  function rackLatency(strip, sampleRate, fromSlotIndex) {
    const rack = strip && Array.isArray(strip.fxRack) ? strip.fxRack : [];
    let total = 0;
    for (let i = fromSlotIndex || 0; i < rack.length; i += 1) total += FxCore.slotLatency(rack[i], sampleRate);
    return total;
  }

  /**
   * Works out how late each strip's signal runs and the delay every connection needs so that everything
   * meeting at a bus (or at a sidechain input) is lined up again.
   *
   *   inLag(strip)   how late the signal is where it enters the strip's rack
   *   outLag(strip)  inLag + the rack's own latency
   *   edge delay     inLag(destination) [+ latency of the slots before a sidechained slot] - outLag(source)
   *
   * `options.rackStart` maps a strip id to the first slot that actually runs (the earlier ones were rendered
   * ahead of time); such a strip, like a track, has no upstream lag of its own.
   */
  function computeDelayCompensation(state, sampleRate, options) {
    const o = options || {};
    const rackStart = o.rackStart || {};
    const check = validateRouting(state);
    if (!check.ok) return { ok: false, errors: check.errors };
    const sr = Number(sampleRate) || 48000;
    const inLag = new Map();
    const outLag = new Map();
    const rackLag = new Map();
    const preSlot = (strip, slotId) => {
      const rack = strip.fxRack || [];
      let total = 0;
      for (let i = rackStart[strip.id] || 0; i < rack.length; i += 1) {
        if (rack[i].id === slotId) return total;
        total += FxCore.slotLatency(rack[i], sr);
      }
      return total;
    };
    check.order.forEach((id) => {
      const strip = getStrip(state, id);
      const isSource = kindOf(state, id) === "track" || rackStart[id] != null;
      let lag = 0;
      check.edges.forEach((e) => {
        if (e.to !== id) return;
        if (e.kind === "sidechain") {
          const slotIndex = (strip.fxRack || []).findIndex((s) => s.id === e.slotId);
          if (slotIndex < (rackStart[id] || 0)) return;
          lag = Math.max(lag, outLag.get(e.from) - preSlot(strip, e.slotId));
        } else if (!isSource) {
          lag = Math.max(lag, outLag.get(e.from));
        }
      });
      const own = rackLatency(strip, sr, rackStart[id] || 0);
      inLag.set(id, lag);
      rackLag.set(id, own);
      outLag.set(id, lag + own);
    });
    const edges = check.edges.map((e) => {
      const dst = getStrip(state, e.to);
      const target = e.kind === "sidechain" ? inLag.get(e.to) + preSlot(dst, e.slotId) : inLag.get(e.to);
      return Object.assign({}, e, { delay: Math.max(0, target - outLag.get(e.from)) });
    });
    return { ok: true, order: check.order, edges, inLag, outLag, rackLag, totalLatency: outLag.get(MASTER_ID) || 0 };
  }

  // ---- automation --------------------------------------------------------------------------------------

  /**
   * Value of an automation clip at a time. Points are { t (seconds on the timeline), v, shape?, tension? };
   * the shape of a point describes the segment that starts at it: "linear" (default; `tension` -1..1 bends
   * it), "hold" (step) or "smooth" (S-curve). Before the first / after the last point the value holds.
   */
  function evaluateClip(clip, timeSec) {
    const pts = clip && Array.isArray(clip.points) ? clip.points : [];
    if (pts.length === 0) return null;
    const t = Number(timeSec) || 0;
    if (t <= pts[0].t) return pts[0].v;
    const last = pts[pts.length - 1];
    if (t >= last.t) return last.v;
    let lo = 0;
    let hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t <= t) lo = mid; else hi = mid;
    }
    const a = pts[lo];
    const b = pts[hi];
    if (a.shape === "hold") return a.v;
    let f = (t - a.t) / Math.max(1e-9, b.t - a.t);
    if (a.shape === "smooth") {
      f = f * f * (3 - 2 * f);
    } else {
      const k = clamp(Number(a.tension) || 0, -1, 1) * 5;
      if (Math.abs(k) > 1e-6) f = (Math.exp(k * f) - 1) / (Math.exp(k) - 1);
    }
    return a.v + (b.v - a.v) * f;
  }

  function evaluateLane(points, timeSec) {
    // The original per-track lanes: [{ timeSec, value }], straight lines.
    if (Engine && typeof Engine.evaluateAutomation === "function") return Engine.evaluateAutomation(points, timeSec, 0);
    return evaluateClip({ points: points.map((p) => ({ t: p.timeSec, v: p.value })) }, timeSec);
  }

  function paramRange(state, target) {
    const strip = getStrip(state, target.ownerId);
    if (!strip) return null;
    if (!target.slotId) {
      if (String(target.param).startsWith("send:")) return { min: -96, max: 12, def: -6, unit: " dB", label: "Send Level (dB)" };
      const def = STRIP_PARAMS[target.param];
      if (!def || (def.masterOnly && strip.id !== MASTER_ID)) return null;
      return def;
    }
    const slot = (strip.fxRack || []).find((s) => s.id === target.slotId);
    if (!slot) return null;
    if (target.param === "wetDry") return { min: 0, max: 100, def: 100, unit: "%", label: "Mix (%)" };
    const cat = Dsp.FX_CATALOG[slot.type];
    const ctl = cat && (cat.controls || []).find((c) => c.key === target.param);
    return ctl ? { min: ctl.min, max: ctl.max, def: cat.defaultParams[ctl.key], unit: ctl.unit, label: ctl.label } : null;
  }

  function currentValue(state, target) {
    const strip = getStrip(state, target.ownerId);
    if (!strip) return null;
    if (!target.slotId) {
      if (String(target.param).startsWith("send:")) {
        const send = sendsOf(strip).find((s) => s.id === String(target.param).slice(5));
        return send ? Number(send.levelDb) : null;
      }
      const def = STRIP_PARAMS[target.param];
      return def ? Number(strip[target.param] ?? def.def) : null;
    }
    const slot = (strip.fxRack || []).find((s) => s.id === target.slotId);
    if (!slot) return null;
    if (target.param === "wetDry") return Number(slot.wetDry ?? 100);
    const cat = Dsp.FX_CATALOG[slot.type];
    return Number((slot.params || {})[target.param] ?? (cat && cat.defaultParams[target.param]) ?? 0);
  }

  /** Everything an automation clip can be pointed at, with ranges (for the "create automation clip" menu). */
  function listAutomationTargets(state) {
    const out = [];
    listStrips(state).forEach((strip) => {
      Object.keys(STRIP_PARAMS).forEach((param) => {
        const def = STRIP_PARAMS[param];
        if (def.masterOnly && strip.id !== MASTER_ID) return;
        out.push({ ownerId: strip.id, slotId: null, param, label: `${strip.name || strip.id} · ${def.label}`, min: def.min, max: def.max });
      });
      sendsOf(strip).forEach((s) => out.push({ ownerId: strip.id, slotId: null, param: `send:${s.id}`, label: `${strip.name || strip.id} · Send to ${s.to}`, min: -96, max: 12 }));
      (strip.fxRack || []).forEach((slot) => {
        const cat = Dsp.FX_CATALOG[slot.type];
        if (!cat) return;
        out.push({ ownerId: strip.id, slotId: slot.id, param: "wetDry", label: `${strip.name || strip.id} · ${slot.name || cat.name} · Mix`, min: 0, max: 100 });
        (cat.controls || []).forEach((c) => out.push({ ownerId: strip.id, slotId: slot.id, param: c.key, label: `${strip.name || strip.id} · ${slot.name || cat.name} · ${c.label}`, min: c.min, max: c.max }));
      });
    });
    return out;
  }

  function addAutomationClip(state, target, points) {
    const range = paramRange(state, target);
    if (!range) return null;
    pushUndo(state, "Add automation clip");
    const start = currentValue(state, target);
    const clip = {
      id: newId("auto"),
      name: range.label || target.param,
      enabled: true,
      target: { ownerId: target.ownerId, slotId: target.slotId || null, param: target.param },
      points: (Array.isArray(points) && points.length ? points : [{ t: 0, v: start == null ? range.def : start }])
        .map((p) => Object.assign({}, p, { t: Math.max(0, Number(p.t) || 0), v: clamp(Number(p.v), range.min, range.max) }))
        .sort((a, b) => a.t - b.t)
    };
    if (!Array.isArray(state.automationClips)) state.automationClips = [];
    state.automationClips.push(clip);
    return clip;
  }

  function setAutomationPoints(state, clipId, points) {
    const clip = (state.automationClips || []).find((c) => c.id === clipId);
    if (!clip) return false;
    const range = paramRange(state, clip.target) || { min: -Infinity, max: Infinity };
    pushUndo(state, "Edit automation");
    clip.points = (points || [])
      .map((p) => Object.assign({}, p, { t: Math.max(0, Number(p.t) || 0), v: clamp(Number(p.v), range.min, range.max) }))
      .sort((a, b) => a.t - b.t);
    return true;
  }

  function removeAutomationClip(state, clipId) {
    if (!(state.automationClips || []).some((c) => c.id === clipId)) return false;
    pushUndo(state, "Remove automation clip");
    state.automationClips = state.automationClips.filter((c) => c.id !== clipId);
    return true;
  }

  /**
   * All automation in the project as a flat list of bindings { ownerId, slotId, param, at(timeSec) }.
   * `param` is a strip field, "clipGain" (dB on the track's clips), "send:<id>", a slot parameter or
   * "wetDry". The original per-track lanes are translated to the same form; an automation clip on the same
   * target wins over a lane.
   */
  function compileAutomation(state) {
    const byKey = new Map();
    const put = (ownerId, slotId, param, at) => byKey.set(`${ownerId}|${slotId || ""}|${param}`, { ownerId, slotId: slotId || null, param, at });
    const lane = (points, lo, hi) => (t) => clamp(evaluateLane(points, t), lo, hi);
    tracksOf(state).forEach((tr) => {
      const a = tr.automation || {};
      const has = (k) => Array.isArray(a[k]) && a[k].length > 0;
      const slots = enabledSlots(tr);
      if (has("gain")) put(tr.id, null, "gain", lane(a.gain, 0, 1000));
      if (has("pan")) put(tr.id, null, "pan", lane(a.pan, -100, 100));
      if (has("clipGain")) put(tr.id, null, "clipGain", lane(a.clipGain, -120, 60));
      const first = (type) => slots.find((s) => s.type === type);
      if (has("eqPresenceDb") && first("eq")) put(tr.id, first("eq").id, "b3k5", lane(a.eqPresenceDb, -18, 18));
      if (has("compThreshold") && first("compressor")) put(tr.id, first("compressor").id, "threshold", lane(a.compThreshold, -60, 0));
      if (has("reverbSend") && first("reverb")) put(tr.id, first("reverb").id, "wet", lane(a.reverbSend, 0, 100));
      if (has("fxWetDry")) slots.forEach((s) => put(tr.id, s.id, "wetDry", lane(a.fxWetDry, 0, 100)));
    });
    (state.automationClips || []).forEach((clip) => {
      if (!clip || clip.enabled === false || !clip.target || !Array.isArray(clip.points) || clip.points.length === 0) return;
      const range = paramRange(state, clip.target);
      if (!range) return;
      put(clip.target.ownerId, clip.target.slotId, clip.target.param, (t) => clamp(evaluateClip(clip, t), range.min, range.max));
    });
    return Array.from(byKey.values());
  }

  /** Longest effect tail in the project, in seconds (reverbs, delays), for the end of an export. */
  function tailSeconds(state) {
    return Dsp.computeRackTailSeconds(tracksOf(state).concat(busesOf(state)), state.masterTrack || null);
  }

  return {
    MAX_FX_SLOTS,
    MASTER_ID,
    STRIP_DEFAULTS,
    STRIP_PARAMS,
    listStrips,
    getStrip,
    kindOf,
    outputOf,
    listEdges,
    topologicalOrder,
    validateRouting,
    wouldCreateCycle,
    createBus,
    addBus,
    removeBus,
    setOutput,
    addSend,
    updateSend,
    removeSend,
    setSidechain,
    setStrip,
    canAddFx,
    audibility,
    rackLatency,
    computeDelayCompensation,
    evaluateClip,
    paramRange,
    currentValue,
    listAutomationTargets,
    addAutomationClip,
    setAutomationPoints,
    removeAutomationClip,
    compileAutomation,
    tailSeconds
  };
});
