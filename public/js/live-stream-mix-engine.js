/**
 * Mix engine: renders the project (clips -> tracks -> buses -> master) block by block with the FX core.
 *
 * The same renderer produces the preview and the export, so the file you upload is the mix you heard. It
 * runs the routing described by live-stream-mixer.js: per-strip racks, buses, sends, sidechains, the
 * post-fader strip, automation (lanes and clips) and plugin delay compensation. The mix bus is 64-bit.
 *
 * No DOM and no Web Audio in here: sources are plain Float32Array channels, output is Float32Array.
 *
 *   const r = MixEngine.createMixRenderer({ state, sources, sampleRate });
 *   r.seek(0);
 *   const { left, right } = r.render(48000);        // the next second of the mix, already latency-aligned
 *
 * Output is identical however the frames are split across render() calls (processing always runs in fixed
 * blocks counted from the last seek).
 *
 * Audio that was rendered ahead of time replaces part of a strip:
 *   frozen[trackId] = [L, R]                   the track's clips + rack (track volume and pan still apply)
 *   prefix[stripId] = { audio: [L, R], slots } everything up to and including the first `slots` rack slots
 *                                              (how VST3 slots, processed by the bridge, enter the mix)
 * and `tap: { stripId, slotIndex }` renders what arrives at one rack slot instead of the mix (used to
 * produce those two). Instead of arrays, frozen / prefix audio can be a streamed source,
 * `{ provider: true, read(timelineFrame, n, L, R) }`, filled ahead of each render (the export streams VST3
 * slots this way).
 *
 * The export on several cores (live-stream-parallel-mix.js) splits the work along strips, bit for bit:
 *   segment: { stripId, fromSlot, toSlot, input, aligned }  renders one track's chain only: its clips, volume
 *       and pan, then rack slots fromSlot..toSlot-1 (or, with `input`, slots from fromSlot on that input),
 *       block by block on the mix's own clock. renderRaw() returns those blocks as 64-bit floats.
 *   remote: { [trackId]: { fromSlot, provider } }  in the mix, the track's chain up to slot fromSlot is read
 *       from provider.read(engineFrame, n, L, R) (what a segment worker rendered) instead of being computed.
 * Delay compensation is computed on the whole project either way, so every block meets the same numbers.
 * Clip audio may be a PagedPcm (live-stream-paged-pcm.js): a stem read from its file page by page.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(
      require("./live-stream-dsp"),
      require("./live-stream-fx-core"),
      require("./live-stream-mixer"),
      require("./live-stream-daw-engine")
    );
  } else {
    root.LiveStreamMixEngine = factory(root.LiveStreamDsp, root.LiveStreamFxCore, root.LiveStreamMixer, root.LiveStreamDawEngine);
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function (Dsp, FxCore, Mixer, Engine) {
  "use strict";

  const DEFAULT_BLOCK = 256;
  const HALF_PI = Math.PI / 2;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const dbToLin = (db) => Math.pow(10, db / 20);
  const faderGain = (db) => (db <= -96 ? 0 : Math.pow(10, db / 20));

  function channelsOf(audio) {
    if (!audio) return null;
    if (audio.compact && audio.data) return [audio.data, null]; // a CompactPcm stem: read with scalesOf()
    if (Array.isArray(audio)) return audio[0] ? [audio[0], audio[1] || null] : null;
    if (typeof audio.getChannelData === "function") {
      return [audio.getChannelData(0), audio.numberOfChannels > 1 ? audio.getChannelData(1) : null];
    }
    return null;
  }
  // A CompactPcm holds 16-bit integers: k * (1 / 32768) is exactly the float the stem decodes to, so the
  // mix is bit-identical to reading float samples (and for float sources the scale is 1).
  function scalesOf(audio) {
    const s = audio && audio.compact ? Number(audio.scale) || 1 : 1;
    return [s, s];
  }

  function rateOf(audio, fallback) {
    return audio && !Array.isArray(audio) && Number(audio.sampleRate) ? Number(audio.sampleRate) : fallback;
  }

  /** Reasons this project cannot go through the engine (empty = it can). */
  function canRender(state, sources, sampleRate) {
    const reasons = [];
    const check = Mixer.validateRouting(state);
    if (!check.ok) check.errors.forEach((e) => reasons.push(e.message));
    const sr = Number(sampleRate) || 48000;
    (state.clips || []).forEach((c) => {
      const src = sources && sources[c.sourceId];
      if (!src) return;
      [src.stereo, src.ch1, src.ch2].forEach((a) => {
        if (a && rateOf(a, sr) !== sr) reasons.push(`Source "${c.sourceId}" is ${rateOf(a, sr)} Hz, the mix runs at ${sr} Hz.`);
      });
    });
    return Array.from(new Set(reasons));
  }

  /** Where each strip's rack starts: after the whole rack of a frozen track, after a prefix's slots. */
  function computeRackStart(state, frozen, prefix) {
    const rackStart = {};
    (state.tracks || []).forEach((t) => { if (frozen && frozen[t.id]) rackStart[t.id] = (t.fxRack || []).length; });
    Object.keys(prefix || {}).forEach((id) => { if (Mixer.getStrip(state, id)) rackStart[id] = prefix[id].slots; });
    return rackStart;
  }

  function createMixRenderer(options) {
    const o = options || {};
    const sr = Number(o.sampleRate) || 48000;
    const B = Math.max(16, Number(o.blockSize) || DEFAULT_BLOCK);
    const sources = o.sources || {};
    const getState = typeof o.state === "function" ? o.state : () => o.state;
    const frozen = o.frozen || {};
    const prefix = o.prefix || {};
    const tap = o.tap || null;
    const forceAudible = new Set(o.forceAudible || []);
    const remote = o.remote || {};
    const segment = o.segment
      ? Object.assign({ fromSlot: 0, toSlot: Infinity, input: null, aligned: false }, o.segment)
      : null;
    if (segment && segment.aligned && (segment.fromSlot > 0 || segment.input)) {
      throw new Error("An aligned segment must start at the clips (fromSlot 0, no input).");
    }
    const isProvider = (a) => Boolean(a && a.provider === true && typeof a.read === "function");

    let plan = null;
    let pos = 0;          // engine clock: timeline frame of a signal with no lag
    let discard = 0;      // output frames still to drop after a seek (the mix runs `latency` frames late)
    let emitted = 0;
    let seekFrame = 0;
    const outL = new Float64Array(B);
    const outR = new Float64Array(B);
    let outRead = 0;
    let outAvail = 0;

    function build() {
      const state = getState();
      const rackStart = computeRackStart(state, frozen, prefix);
      // a segment worker has no frozen / prefix audio of its own: it gets the mix's rack starts instead
      if (o.rackStart) Object.keys(o.rackStart).forEach((id) => { rackStart[id] = o.rackStart[id]; });
      const pdc = Mixer.computeDelayCompensation(state, sr, { rackStart });
      if (!pdc.ok) {
        const err = new Error(pdc.errors[0].message);
        err.code = "routing";
        err.errors = pdc.errors;
        throw err;
      }
      const audible = Mixer.audibility(state);
      const old = plan;
      const strips = new Map();
      const unrendered = [];

      pdc.order.forEach((id) => {
        const ref = Mixer.getStrip(state, id);
        const kind = Mixer.kindOf(state, id);
        const prev = old && old.strips.get(id);
        const frozenRaw = kind === "track" ? frozen[id] : null;
        const prefixRaw = !frozenRaw && prefix[id] ? prefix[id].audio : null;
        const frozenAudio = isProvider(frozenRaw) ? frozenRaw : channelsOf(frozenRaw);
        const prefixAudio = !frozenAudio ? (isProvider(prefixRaw) ? prefixRaw : channelsOf(prefixRaw)) : null;
        const remoteChain = kind === "track" && !frozenAudio && !prefixAudio && remote[id] ? remote[id] : null;
        const s = {
          id,
          kind,
          ref,
          inL: prev ? prev.inL : new Float64Array(B),
          inR: prev ? prev.inR : new Float64Array(B),
          preL: null,
          preR: null,
          inLag: pdc.inLag.get(id),
          audible: forceAudible.has(id) || audible.get(id) !== false,
          source: frozenAudio ? { audio: frozenAudio, frozen: true } : prefixAudio ? { audio: prefixAudio, frozen: false } : null,
          remote: remoteChain ? { fromSlot: Math.max(0, Number(remoteChain.fromSlot) || 0), provider: remoteChain.provider } : null,
          slots: [],
          slotById: new Map(),
          edges: [],
          items: [],
          auto: {},
          sendAuto: new Map(),
          ramp: prev ? prev.ramp : {},
          meter: prev ? prev.meter : { l: 0, r: 0 }
        };
        const rack = Array.isArray(ref.fxRack) ? ref.fxRack : [];
        // the slots this renderer runs: a segment worker only its own range of its strip; the mix skips what a
        // remote chain already did
        let first = rackStart[id] || 0;
        let last = rack.length;
        if (segment) {
          if (id !== segment.stripId) last = 0;
          else {
            first = Math.max(first, segment.fromSlot);
            last = Math.min(last, segment.toSlot);
          }
        } else if (s.remote) {
          first = Math.max(first, s.remote.fromSlot);
        }
        for (let i = first; i < last; i += 1) {
          const slot = rack[i];
          if (!slot || slot.enabled === false) continue;
          const before = prev && prev.slotById.get(slot.id);
          let proc;
          if (before && before.type === slot.type) {
            proc = before.proc;
            proc.update(slot);
          } else {
            proc = FxCore.createSlotProcessor(slot, sr);
          }
          if (FxCore.EXTERNAL_TYPES.includes(slot.type)) unrendered.push({ stripId: id, slotId: slot.id, slotIndex: i });
          const entry = { id: slot.id, type: slot.type, ref: slot, proc, index: i, key: null, auto: [], wetAuto: null, applied: null };
          s.slots.push(entry);
          s.slotById.set(slot.id, entry);
        }
        strips.set(id, s);
      });

      const oldEdges = old ? old.edgeByKey : new Map();
      const edgeByKey = new Map();
      // a segment worker sends nothing anywhere: its strip's output goes back to the mix
      (segment ? [] : pdc.edges).forEach((e) => {
        const from = strips.get(e.from);
        const to = strips.get(e.to);
        if (!from || !to) return;
        let keySlot = null;
        if (e.kind === "sidechain") {
          keySlot = to.slotById.get(e.slotId);
          if (!keySlot) return; // that slot was rendered ahead of time
          if (!keySlot.key) keySlot.key = { L: new Float64Array(B), R: new Float64Array(B) };
        } else if (to.source) {
          return; // the destination's input was rendered ahead of time
        }
        const key = `${e.from}>${e.to}:${e.kind}:${e.sendId || e.slotId || ""}`;
        const before = oldEdges.get(key);
        const reuse = before && before.delay === e.delay;
        const edge = {
          kind: e.kind,
          delay: e.delay,
          sendId: e.sendId || null,
          dstL: keySlot ? keySlot.key.L : to.inL,
          dstR: keySlot ? keySlot.key.R : to.inR,
          ringL: reuse ? before.ringL : e.delay > 0 ? new Float64Array(e.delay) : null,
          ringR: reuse ? before.ringR : e.delay > 0 ? new Float64Array(e.delay) : null,
          ringPos: reuse ? before.ringPos : 0,
          lastGain: reuse ? before.lastGain : null
        };
        from.edges.push(edge);
        edgeByKey.set(key, edge);
      });

      Mixer.compileAutomation(state).forEach((b) => {
        const s = strips.get(b.ownerId);
        if (!s) return;
        if (!b.slotId) {
          if (String(b.param).startsWith("send:")) s.sendAuto.set(String(b.param).slice(5), b.at);
          else s.auto[b.param] = b.at;
          return;
        }
        const entry = s.slotById.get(b.slotId);
        if (!entry) return;
        if (b.param === "wetDry") entry.wetAuto = b.at;
        else entry.auto.push({ param: b.param, at: b.at });
      });

      // Clips. Spine clips of a two-track recording feed the CH1 and CH2 tracks; everything else plays on
      // its own track (or the first one).
      const tracks = state.tracks || [];
      const firstTrack = tracks[0] ? strips.get(tracks[0].id) : null;
      const byRole = (role) => {
        const t = tracks.find((tr) => tr.role === role);
        return (t && strips.get(t.id)) || firstTrack;
      };
      const layout = Engine.computeTimelineLayout(state.clips || []);
      const spineLane = firstTrack ? firstTrack.auto.clipGain || null : null;
      layout.items.forEach((item, i) => {
        const c = item.clip;
        const src = sources[c.sourceId];
        if (!src) return;
        const next = i + 1 < layout.items.length && !c.trackId ? layout.items[i + 1] : null;
        const fi = Math.max(Number(c.fadeInSec) || 0, item.effectiveCrossfade || 0);
        const fo = Math.max(Number(c.fadeOutSec) || 0, next && next.effectiveCrossfade ? next.effectiveCrossfade : 0);
        const startFrame = Math.round(item.timelineStart * sr);
        const endFrame = startFrame + Math.round(item.duration * sr);
        const fiFrames = fi > 0.01 ? Math.round(fi * sr) : 0;
        const base = {
          srcId: c.sourceId,
          startFrame,
          endFrame,
          srcStart: Math.round((Number(c.sourceStart) || 0) * sr),
          gain: dbToLin(Number(c.gainDb) || 0),
          fiFrames,
          foStart: fo > 0.01 ? Math.max(startFrame + fiFrames, endFrame - Math.round(fo * sr)) : -1
        };
        const add = (strip, audio, forceStereo, lane) => {
          if (!strip || strip.source) return;
          if (audio && audio.paged) {
            strip.items.push(Object.assign({ paged: audio, chans: null, scales: [1, 1], forceStereo, clipGainAt: lane }, base));
            return;
          }
          const chans = channelsOf(audio);
          if (!chans) return;
          strip.items.push(Object.assign({ chans, scales: scalesOf(audio), forceStereo, clipGainAt: lane }, base));
        };
        if (c.trackId) {
          const own = strips.get(c.trackId);
          const target = own && own.kind === "track" ? own : firstTrack && byRole("ch1");
          add(target, src.stereo || src.ch1 || src.ch2, false, own ? own.auto.clipGain || null : null);
        } else if (src.hasTwoTracks) {
          add(byRole("ch1"), src.ch1, true, spineLane);
          add(byRole("ch2"), src.ch2, true, spineLane);
        } else if (src.stereo) {
          add(byRole("ch1"), src.stereo, false, spineLane);
        }
      });

      let list = pdc.order.map((id) => strips.get(id));
      let latency = pdc.totalLatency;
      let seg = null;
      if (tap) {
        const s = strips.get(tap.stripId);
        if (!s) throw new Error(`Cannot tap "${tap.stripId}": no such channel.`);
        latency = s.inLag;
        s.slots.forEach((sl) => { if (sl.index < tap.slotIndex) latency += sl.proc.latency; });
      }
      if (segment) {
        seg = strips.get(segment.stripId);
        if (!seg || seg.kind !== "track" || seg.source) throw new Error(`Cannot render "${segment.stripId}" on its own: it is not a plain track.`);
        list = [seg];
        // raw blocks are consumed at the mix's own clock; aligned output is what a tap at toSlot gives
        latency = 0;
        if (segment.aligned) {
          latency = seg.inLag;
          seg.slots.forEach((sl) => { latency += sl.proc.latency; });
        }
      }
      plan = { strips, list, edgeByKey, latency, unrendered, seg, rackStart, totalFrames: Math.round(layout.totalDuration * sr) };
      return plan;
    }

    function reset() {
      plan.list.forEach((s) => {
        s.ramp = {};
        s.meter = { l: 0, r: 0 };
        s.slots.forEach((sl) => { sl.proc.reset(); sl.applied = null; });
        s.edges.forEach((e) => {
          if (e.ringL) { e.ringL.fill(0); e.ringR.fill(0); }
          e.ringPos = 0;
          e.lastGain = null;
        });
      });
    }

    function fillClips(s, start, n, t0, t1) {
      let mode = 0;
      for (let k = 0; k < s.items.length; k += 1) {
        const it = s.items[k];
        if (it.endFrame <= start || it.startFrame >= start + n) continue;
        const i0 = Math.max(0, it.startFrame - start);
        const i1 = Math.min(n, it.endFrame - start);
        let cL;
        let cR;
        let len;
        let base = 0; // a paged source's view starts at source frame `base`
        let stereo;
        if (it.paged) {
          const v = it.paged.view(it.srcStart + (start + i0 - it.startFrame), it.srcStart + (start + i1 - it.startFrame));
          cL = v.L;
          cR = v.R || v.L;
          base = v.base;
          len = it.paged.length;
          stereo = Boolean(v.R);
        } else {
          cL = it.chans[0];
          cR = it.chans[1] || cL;
          len = cL.length;
          stereo = Boolean(it.chans[1]);
        }
        const sL = it.scales[0];
        const sR = stereo ? it.scales[1] : sL;
        mode = Math.max(mode, stereo || it.forceStereo ? 2 : 1);
        let a0 = 1;
        let a1 = 1;
        if (it.clipGainAt) { a0 = dbToLin(it.clipGainAt(t0)); a1 = dbToLin(it.clipGainAt(t1)); }
        const fadeOutLen = Math.max(1, it.endFrame - it.foStart);
        for (let i = i0; i < i1; i += 1) {
          const f = start + i;
          const sf = it.srcStart + (f - it.startFrame);
          if (sf < 0 || sf >= len) continue;
          let g = it.gain;
          if (it.fiFrames > 0 && f - it.startFrame < it.fiFrames) g = 0.0001 + (it.gain - 0.0001) * ((f - it.startFrame) / it.fiFrames);
          else if (it.foStart >= 0 && f >= it.foStart) g = it.gain + (0.0001 - it.gain) * ((f - it.foStart) / fadeOutLen);
          if (it.clipGainAt) g *= a0 + (a1 - a0) * (i / n);
          s.inL[i] += cL[sf - base] * sL * g;
          s.inR[i] += cR[sf - base] * sR * g;
        }
      }
      return mode;
    }

    function readAudio(chans, start, L, R, n) {
      if (isProvider(chans)) {
        chans.read(start, n, L, R);
        return;
      }
      const aL = chans[0];
      const aR = chans[1] || aL;
      for (let i = 0; i < n; i += 1) {
        const f = start + i;
        if (f >= 0 && f < aL.length) { L[i] = aL[f]; R[i] = aR[f]; } else { L[i] = 0; R[i] = 0; }
      }
    }

    // Start/end values of a strip parameter for this block: automation if there is any, otherwise the
    // stored value, ramped from wherever the last block ended (so a knob moved during playback glides).
    function span(s, name, t0, t1, stored, map) {
      const at = s.auto[name];
      const end = map(at ? at(t1) : stored);
      let start = s.ramp[name];
      if (start == null) start = at ? map(at(t0)) : end;
      s.ramp[name] = end;
      return [start, end];
    }

    function preStage(s, n, t0, t1, mono) {
      const L = s.inL;
      const R = s.inR;
      if (s.kind === "master") {
        const [g0, g1] = span(s, "inputTrimDb", t0, t1, Number(s.ref.inputTrimDb) || 0, (db) => dbToLin(clamp(db, -60, 24)));
        if (g0 === 1 && g1 === 1) return;
        for (let i = 0; i < n; i += 1) { const g = g0 + (g1 - g0) * (i / n); L[i] *= g; R[i] *= g; }
        return;
      }
      const sign = s.ref.polarity && !(s.source && s.source.frozen) ? -1 : 1;
      const live = s.audible ? 1 : 0;
      const [g0, g1] = span(s, "gain", t0, t1, Number(s.ref.gain ?? 100), (v) => Math.max(0, v / 100) * live);
      const [p0, p1] = span(s, "pan", t0, t1, Number(s.ref.pan) || 0, (v) => clamp(v / 100, -1, 1));
      const panning = p0 !== 0 || p1 !== 0 || mono;
      for (let i = 0; i < n; i += 1) {
        const f = i / n;
        const g = (g0 + (g1 - g0) * f) * sign;
        let l = L[i] * g;
        let r = R[i] * g;
        if (panning) {
          // Same law as the Web Audio StereoPanner the studio used before (so old projects sound the same).
          const p = p0 + (p1 - p0) * f;
          if (mono) {
            const x = (p + 1) * 0.5 * HALF_PI;
            r = l * Math.sin(x);
            l *= Math.cos(x);
          } else if (p < 0) {
            const x = (p + 1) * HALF_PI;
            l += r * Math.cos(x);
            r *= Math.sin(x);
          } else if (p > 0) {
            const x = p * HALF_PI;
            r += l * Math.sin(x);
            l *= Math.cos(x);
          }
        }
        L[i] = l;
        R[i] = r;
      }
    }

    function runSlot(s, sl, n, t0) {
      if (sl.wetAuto) sl.proc.setWet(sl.wetAuto(t0));
      if (sl.auto.length) {
        let sig = "";
        const over = {};
        for (let k = 0; k < sl.auto.length; k += 1) {
          const v = sl.auto[k].at(t0);
          over[sl.auto[k].param] = v;
          sig += v + ",";
        }
        if (sig !== sl.applied) {
          sl.proc.setParams(Object.assign({}, sl.ref.params, over));
          sl.applied = sig;
        }
      }
      sl.proc.process(s.inL, s.inR, n, sl.key);
    }

    function postStage(s, n, t0, t1) {
      const L = s.inL;
      const R = s.inR;
      const ref = s.ref;
      const [w0, w1] = span(s, "stereoSeparation", t0, t1, Number(ref.stereoSeparation) || 0, (v) => 1 + clamp(v, -100, 100) / 100);
      const [b0, b1] = span(s, "postPan", t0, t1, Number(ref.postPan) || 0, (v) => clamp(v / 100, -1, 1));
      const level = s.kind === "master" ? Math.max(0, Number(ref.gain ?? 100) / 100) : s.source && !s.source.frozen && !s.audible ? 0 : 1;
      const levelSpan = s.kind === "master" ? span(s, "gain", t0, t1, Number(ref.gain ?? 100), (v) => Math.max(0, v / 100)) : [level, level];
      const [f0, f1] = span(s, "faderDb", t0, t1, Number(ref.faderDb) || 0, faderGain);
      const shaped = w0 !== 1 || w1 !== 1 || b0 !== 0 || b1 !== 0;
      let peakL = s.meter.l;
      let peakR = s.meter.r;
      for (let i = 0; i < n; i += 1) {
        const f = i / n;
        let l = L[i];
        let r = R[i];
        if (shaped) {
          const w = w0 + (w1 - w0) * f;
          const mid = (l + r) * 0.5;
          const side = (l - r) * 0.5 * w;
          l = mid + side;
          r = mid - side;
          const b = b0 + (b1 - b0) * f;
          if (b > 0) l *= 1 - b; else if (b < 0) r *= 1 + b;
        }
        const g = (f0 + (f1 - f0) * f) * (levelSpan[0] + (levelSpan[1] - levelSpan[0]) * f);
        l *= g;
        r *= g;
        L[i] = l;
        R[i] = r;
        const al = l < 0 ? -l : l;
        const ar = r < 0 ? -r : r;
        if (al > peakL) peakL = al;
        if (ar > peakR) peakR = ar;
      }
      s.meter.l = peakL;
      s.meter.r = peakR;
    }

    function pushEdge(e, srcL, srcR, n, g0, g1) {
      const dL = e.dstL;
      const dR = e.dstR;
      const delay = e.delay;
      if (delay === 0) {
        for (let i = 0; i < n; i += 1) {
          const g = g0 + (g1 - g0) * (i / n);
          dL[i] += srcL[i] * g;
          dR[i] += srcR[i] * g;
        }
        return;
      }
      let p = e.ringPos;
      for (let i = 0; i < n; i += 1) {
        const g = g0 + (g1 - g0) * (i / n);
        dL[i] += e.ringL[p];
        dR[i] += e.ringR[p];
        e.ringL[p] = srcL[i] * g;
        e.ringR[p] = srcR[i] * g;
        p += 1;
        if (p === delay) p = 0;
      }
      e.ringPos = p;
    }

    function processBlock() {
      const n = B;
      const list = plan.list;
      for (let k = 0; k < list.length; k += 1) {
        const s = list[k];
        s.inL.fill(0);
        s.inR.fill(0);
        for (let j = 0; j < s.slots.length; j += 1) {
          const key = s.slots[j].key;
          if (key) { key.L.fill(0); key.R.fill(0); }
        }
      }
      for (let k = 0; k < list.length; k += 1) {
        const s = list[k];
        const t0 = (pos - s.inLag) / sr;
        const t1 = t0 + n / sr;
        let mode = 2;
        if (s.remote) {
          // clips, volume / pan and the first rack slots were rendered by a segment worker for this block
          s.remote.provider.read(pos, n, s.inL, s.inR);
        } else {
          if (s.source) readAudio(s.source.audio, pos - s.inLag, s.inL, s.inR, n);
          else if (s.kind === "track") mode = fillClips(s, pos - s.inLag, n, t0, t1);
          if (!s.source || s.source.frozen) preStage(s, n, t0, t1, mode === 1);
        }

        const tapped = tap && tap.stripId === s.id;
        let captured = false;
        for (let j = 0; j < s.slots.length; j += 1) {
          const sl = s.slots[j];
          if (tapped && sl.index >= tap.slotIndex) { captured = true; break; }
          runSlot(s, sl, n, t0);
        }
        if (tapped) {
          void captured;
          outL.set(s.inL);
          outR.set(s.inR);
          pos += n;
          return;
        }

        const preSends = s.edges.some((e) => e.kind === "send" && sendOf(s, e).pre);
        if (preSends) {
          if (!s.preL) { s.preL = new Float64Array(B); s.preR = new Float64Array(B); }
          s.preL.set(s.inL);
          s.preR.set(s.inR);
        }
        postStage(s, n, t0, t1);

        for (let j = 0; j < s.edges.length; j += 1) {
          const e = s.edges[j];
          if (e.kind !== "send") { pushEdge(e, s.inL, s.inR, n, 1, 1); continue; }
          const send = sendOf(s, e);
          const at = s.sendAuto.get(e.sendId);
          const g1 = faderGain(at ? at(t1) : Number(send.levelDb ?? -6));
          const g0 = e.lastGain == null ? (at ? faderGain(at(t0)) : g1) : e.lastGain;
          e.lastGain = g1;
          if (send.pre) pushEdge(e, s.preL, s.preR, n, g0, g1);
          else pushEdge(e, s.inL, s.inR, n, g0, g1);
        }
        if (s.kind === "master") {
          outL.set(s.inL);
          outR.set(s.inR);
        }
      }
      pos += n;
    }

    function sendOf(s, e) {
      return (s.ref.sends || []).find((x) => x.id === e.sendId) || { levelDb: -6, pre: false };
    }

    // One block of a segment: the strip's clips (or the previous segment's output), then its slot range.
    function processSegmentBlock() {
      const n = B;
      const s = plan.seg;
      const t0 = (pos - s.inLag) / sr;
      const t1 = t0 + n / sr;
      if (segment.input) {
        segment.input.read(pos, n, s.inL, s.inR);
      } else {
        s.inL.fill(0);
        s.inR.fill(0);
        const mode = fillClips(s, pos - s.inLag, n, t0, t1);
        preStage(s, n, t0, t1, mode === 1);
      }
      for (let j = 0; j < s.slots.length; j += 1) runSlot(s, s.slots[j], n, t0);
      outL.set(s.inL);
      outR.set(s.inR);
      pos += n;
    }

    function step() {
      if (segment) processSegmentBlock();
      else processBlock();
    }

    // 64-bit blocks of a raw segment (what the mix's provider hands back), `frames` a multiple of the block.
    function renderRaw(dstL, dstR, offset, frames) {
      if (!plan) { build(); seek(0); }
      if (!segment || plan.latency !== 0) throw new Error("renderRaw is for raw segments.");
      if (frames % B !== 0 || outAvail !== 0) throw new Error(`renderRaw renders whole blocks of ${B} frames.`);
      for (let done = 0; done < frames; done += B) {
        processSegmentBlock();
        dstL.set(outL, offset + done);
        dstR.set(outR, offset + done);
      }
      emitted += frames;
    }

    // The engine clock after the next renderInto(frames): a provider must hold the blocks up to there.
    function engineEndFor(frames) {
      if (!plan) { build(); seek(0); }
      let need = frames - outAvail;
      let skip = discard;
      let end = pos;
      while (need > 0) {
        end += B;
        const d = Math.min(skip, B);
        skip -= d;
        need -= B - d;
      }
      return end;
    }

    // The paged source frames the next `frames` engine frames will read (to load them first).
    function sourceRangesFor(frames) {
      if (!plan) { build(); seek(0); }
      const out = [];
      (plan.seg ? [plan.seg] : plan.list).forEach((s) => {
        if (s.kind !== "track" || s.source || s.remote) return;
        const f0 = pos - s.inLag;
        const f1 = f0 + frames;
        s.items.forEach((it) => {
          if (!it.paged) return;
          const a = Math.max(f0, it.startFrame);
          const b = Math.min(f1, it.endFrame);
          if (a >= b) return;
          const sf0 = Math.max(0, it.srcStart + (a - it.startFrame));
          const sf1 = Math.min(it.paged.length, it.srcStart + (b - it.startFrame));
          if (sf0 < sf1) out.push({ audio: it.paged, sf0, sf1 });
        });
      });
      return out;
    }

    function renderInto(dstL, dstR, offset, frames) {
      if (!plan) { build(); seek(0); }
      let done = 0;
      while (done < frames) {
        if (outAvail === 0) {
          step();
          outRead = 0;
          outAvail = B;
          if (discard > 0) {
            const d = Math.min(discard, B);
            discard -= d;
            outRead = d;
            outAvail = B - d;
          }
          continue;
        }
        const take = Math.min(outAvail, frames - done);
        for (let i = 0; i < take; i += 1) {
          dstL[offset + done + i] = outL[outRead + i];
          dstR[offset + done + i] = outR[outRead + i];
        }
        outRead += take;
        outAvail -= take;
        done += take;
      }
      emitted += frames;
    }

    function seek(frame) {
      if (!plan) build();
      reset();
      seekFrame = Math.max(0, Math.round(Number(frame) || 0));
      pos = seekFrame;
      discard = plan.latency;
      emitted = 0;
      outAvail = 0;
      outRead = 0;
    }

    return {
      sampleRate: sr,
      blockSize: B,
      /** Start (or restart) at a timeline frame with every effect cleared. */
      seek,
      /** Next `frames` frames of the mix. */
      render(frames) {
        const left = new Float32Array(frames);
        const right = new Float32Array(frames);
        renderInto(left, right, 0, frames);
        return { left, right };
      },
      renderInto,
      /** A raw segment's next blocks as 64-bit floats (dstL / dstR Float64Array; frames a multiple of the block). */
      renderRaw,
      /** The engine clock after the next renderInto(frames) (streamed inputs must reach it first). */
      engineEndFor,
      /** [{ audio, sf0, sf1 }]: the paged source frames the next `frames` engine frames read. */
      sourceRangesFor,
      /** A strip's input delay from delay compensation (its clips are read that many frames late). */
      stripLag(id) { if (!plan) build(); const s = plan.strips.get(id); return s ? s.inLag : 0; },
      /** The source ids a track's clips read (to hand a segment worker the same files). */
      stripSources(id) {
        if (!plan) build();
        const s = plan.strips.get(id);
        return s ? Array.from(new Set(s.items.map((it) => it.srcId))) : [];
      },
      /** Strips that receive a sidechain key into one of their slots: [{ stripId, slotId }]. */
      get sidechainTargets() {
        if (!plan) build();
        const out = [];
        plan.list.forEach((s) => s.slots.forEach((sl) => { if (sl.key) out.push({ stripId: s.id, slotId: sl.id, slotIndex: sl.index }); }));
        return out;
      },
      /** Where each strip's rack starts in this render (frozen and pre-rendered parts skipped). */
      get rackStart() { if (!plan) build(); return Object.assign({}, plan.rackStart); },
      /** Engine clock: the next frame the renderer will process (raw segments: the next frame renderRaw returns). */
      get enginePosition() { return pos; },
      /** Continue from another timeline frame without clearing the effects (loop playback). */
      jump(frame) {
        const pending = outAvail + plan.latency;
        pos = Math.max(0, Math.round(Number(frame) || 0));
        return pending;
      },
      /** Pick up edits made to the project while playing (parameters, routing, clips). Effects keep their state. */
      refresh() {
        const hadPlan = Boolean(plan);
        const before = plan ? plan.latency : 0;
        build();
        if (!hadPlan) seek(0);
        return { latencyChanged: plan.latency !== before };
      },
      /** Peak level of every strip since the last call ({ id: [left, right] }, linear). */
      readMeters() {
        const out = {};
        if (!plan) return out;
        plan.list.forEach((s) => { out[s.id] = [s.meter.l, s.meter.r]; s.meter.l = 0; s.meter.r = 0; });
        return out;
      },
      /** Gain-reduction (or similar) meter of one effect, when it has one. */
      slotMeter(stripId, slotId) {
        const s = plan && plan.strips.get(stripId);
        const sl = s && s.slotById.get(slotId);
        return sl ? sl.proc.meter : null;
      },
      get latency() { if (!plan) build(); return plan.latency; },
      get totalFrames() { if (!plan) build(); return plan.totalFrames; },
      /** Timeline frame of the next frame render() will return. */
      get position() { return seekFrame + emitted; },
      /** Slots that need the bridge (VST3) and have not been rendered ahead: they pass audio through. */
      get unrendered() { if (!plan) build(); return plan.unrendered.slice(); }
    };
  }

  /**
   * Render a stretch of the timeline in one go, yielding to the page between chunks.
   * Returns { left, right } (Float32Array, `frames` long, starting at `startFrame`).
   */
  async function renderTimeline(options) {
    const o = options || {};
    const renderer = o.renderer || createMixRenderer(o);
    const start = Math.max(0, Math.round(Number(o.startFrame) || 0));
    const frames = Math.max(0, Math.round(Number(o.frames != null ? o.frames : renderer.totalFrames - start)));
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    const chunk = Math.max(renderer.blockSize, Number(o.chunkFrames) || renderer.sampleRate * 4);
    renderer.seek(start);
    for (let done = 0; done < frames; done += chunk) {
      const n = Math.min(chunk, frames - done);
      renderer.renderInto(left, right, done, n);
      if (typeof o.onProgress === "function") o.onProgress(Math.min(1, (done + n) / frames));
      if (o.yield !== false) await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return { left, right, latency: renderer.latency, unrendered: renderer.unrendered };
  }

  /**
   * A track on its own as "freeze" keeps it: clips -> polarity -> FX rack, at unity volume and centre pan
   * (volume, pan, mute and solo stay live on a frozen track). Sidechain sources still feed its effects.
   */
  function stemState(state, trackId) {
    const neutral = (t) => Object.assign({}, t, {
      gain: 100, pan: 0, mute: false, solo: false,
      automation: Object.assign({}, t.automation, { gain: [], pan: [] })
    });
    return Object.assign({}, state, {
      tracks: (state.tracks || []).map((t) => (t.id === trackId ? neutral(t) : Object.assign({}, t, { solo: false }))),
      buses: (state.buses || []).map((b) => Object.assign({}, b, { solo: false })),
      automationClips: (state.automationClips || []).filter((c) => !(c.target && c.target.ownerId === trackId && !c.target.slotId && (c.target.param === "gain" || c.target.param === "pan")))
    });
  }

  function renderTrackStem(options) {
    const o = options || {};
    const track = (o.state.tracks || []).find((t) => t.id === o.trackId);
    if (!track) return Promise.reject(new Error(`No track "${o.trackId}".`));
    const state = stemState(o.state, o.trackId);
    return renderTimeline(Object.assign({}, o, {
      state,
      renderer: null,
      forceAudible: [o.trackId],
      tap: { stripId: o.trackId, slotIndex: (track.fxRack || []).length }
    }));
  }

  return { DEFAULT_BLOCK, canRender, createMixRenderer, renderTimeline, renderTrackStem, stemState, channelsOf, computeRackStart };
});
