/**
 * VST3 plugins in the DAW, hosted by the local audio bridge.
 *
 * The browser cannot load a VST3; the bridge can (scripts/bp_bridge/vst3_host.py, one worker process per
 * plugin). A rack slot of type "vst3" stores which plugin and its complete state:
 *
 *   slot.plugin = { path, name, state (base64, everything the plugin saves), params? { id: 0..1 } }
 *
 * Before a preview or an export, renderExternalFx() works through every enabled VST3 slot in signal order:
 * it renders what reaches the slot (MixEngine tap), streams that through the plugin, and hands the result
 * to the mix engine as that strip's pre-rendered `prefix`. Everything after the slot keeps running live.
 *
 * Audio only ever travels between this page and the bridge on the same laptop.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./live-stream-mixer"), require("./live-stream-mix-engine"));
  } else {
    root.LiveStreamVst3 = factory(root.LiveStreamMixer, root.LiveStreamMixEngine);
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function (Mixer, MixEngine) {
  "use strict";

  const CHUNK_FRAMES = 48000;      // one second per round trip
  const EDITOR_TIMEOUT_MS = 2 * 60 * 60 * 1000;

  /**
   * `transport` is the bridge storage connection: { request(op, fields, ms), binaryRequest(header, bytes, ms) }
   * (LiveStudioBridgeStorage.createBridgeStorage()).
   */
  function createVst3Client(transport) {
    const req = (op, fields, ms) => transport.request(op, fields || {}, ms);
    const pluginFields = (plugin) => ({
      path: plugin.path,
      pluginName: plugin.pluginName || undefined,
      state: plugin.state || "",
      params: plugin.params || {}
    });
    return {
      /** { available, reason, folders } */
      status: () => req("vst3-status").then((r) => r.vst3),
      /** Plugins installed on the laptop: [{ path, name }] */
      scan: () => req("vst3-scan", {}, 30000).then((r) => r.plugins || []),
      /** Opens a folder picker on the laptop to add another VST3 folder. */
      addFolder: () => req("vst3-add-folder", {}, 10 * 60 * 1000),
      /** Loads the plugin once: { name, manufacturer, parameters, state, latencySamples } */
      describe: (plugin) => req("vst3-describe", pluginFields(plugin), 90000).then((r) => r.plugin),
      /** Opens the plugin's own window on the laptop; resolves with its settings when the window is closed. */
      openEditor: (plugin) => req("vst3-editor", pluginFields(plugin), EDITOR_TIMEOUT_MS).then((r) => r.plugin),

      /**
       * A plugin session for streaming: process(left, right, last) -> { left, right } (aligned with the input:
       * a plugin with latency returns less until `last` flushes it), close().
       */
      async openStream(options) {
        const o = options || {};
        const opened = await req("vst3-open", Object.assign(pluginFields(o.plugin), { sampleRate: o.sampleRate || 48000, channels: 2 }), 90000);
        let closed = false;
        return {
          plugin: opened.plugin,
          async process(left, right, last) {
            const n = left.length;
            const inter = new Float32Array(n * 2);
            for (let i = 0; i < n; i += 1) {
              inter[2 * i] = left[i];
              inter[2 * i + 1] = right[i];
            }
            const bytes = await transport.binaryRequest({ op: "vst3-process", session: opened.session, last: Boolean(last) }, new Uint8Array(inter.buffer), 180000);
            const got = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + (bytes.byteLength - (bytes.byteLength % 8))));
            const m = got.length / 2;
            const outL = new Float32Array(m);
            const outR = new Float32Array(m);
            for (let i = 0; i < m; i += 1) {
              outL[i] = got[2 * i];
              outR[i] = got[2 * i + 1];
            }
            return { left: outL, right: outR };
          },
          async close() {
            if (closed) return;
            closed = true;
            await req("vst3-close", { session: opened.session }).catch(() => { });
          }
        };
      },

      /** Runs stereo audio through the plugin. Returns { left, right } of the same length, aligned. */
      async processAudio(options) {
        const o = options || {};
        const left = o.left;
        const right = o.right || o.left;
        const frames = left.length;
        const opened = await req("vst3-open", Object.assign(pluginFields(o.plugin), { sampleRate: o.sampleRate || 48000, channels: 2 }), 90000);
        const outL = new Float32Array(frames);
        const outR = new Float32Array(frames);
        let written = 0;
        try {
          const step = Math.max(256, Number(o.chunkFrames) || CHUNK_FRAMES);
          for (let off = 0; off < frames || off === 0; off += step) {
            const n = Math.max(0, Math.min(step, frames - off));
            const inter = new Float32Array(n * 2);
            for (let i = 0; i < n; i += 1) {
              inter[2 * i] = left[off + i];
              inter[2 * i + 1] = right[off + i];
            }
            const last = off + step >= frames;
            const bytes = await transport.binaryRequest(
              { op: "vst3-process", session: opened.session, last },
              new Uint8Array(inter.buffer),
              180000
            );
            // A plugin with latency returns less than it was given until the last chunk flushes it.
            const got = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + (bytes.byteLength - (bytes.byteLength % 8))));
            const m = Math.min(got.length / 2, frames - written);
            for (let i = 0; i < m; i += 1) {
              outL[written + i] = got[2 * i];
              outR[written + i] = got[2 * i + 1];
            }
            written += m;
            if (typeof o.onProgress === "function") o.onProgress(Math.min(1, (off + n) / Math.max(1, frames)));
            if (last) break;
          }
        } finally {
          await req("vst3-close", { session: opened.session }).catch(() => { });
        }
        return { left: outL, right: outR, plugin: opened.plugin, frames: written };
      }
    };
  }

  /** Enabled VST3 slots in the order they must be rendered: [{ stripId, slotIndex, slot }]. */
  function listExternalSlots(state, frozen) {
    const check = Mixer.validateRouting(state);
    if (!check.ok) return [];
    const out = [];
    check.order.forEach((id) => {
      if (frozen && frozen[id]) return;   // a frozen track's rack is already baked in
      const strip = Mixer.getStrip(state, id);
      (strip.fxRack || []).forEach((slot, slotIndex) => {
        if (slot && slot.type === "vst3" && slot.enabled !== false) out.push({ stripId: id, slotIndex, slot });
      });
    });
    return out;
  }

  /** Audio covering timeline frames [start, start + length) as a streamed source; silence elsewhere. */
  function windowSource(left, right, start) {
    return {
      provider: true,
      start,
      end: start + left.length,
      read(at, n, L, R) {
        for (let i = 0; i < n; i += 1) {
          const f = at + i - start;
          if (f >= 0 && f < left.length) { L[i] = left[f]; R[i] = right[f]; } else { L[i] = 0; R[i] = 0; }
        }
      }
    };
  }

  /**
   * Pre-renders every VST3 slot. Returns { prefix, rendered, failed: [{ stripId, slotId, name, error }] };
   * pass `prefix` to MixEngine.createMixRenderer / renderTimeline. A slot that fails (plugin missing,
   * bridge gone, crash) is bypassed and reported, never silently dropped. `startFrame` renders a window
   * [startFrame, startFrame + frames) only (the preview of a long session); its prefix is silent outside it.
   */
  async function renderExternalFx(options) {
    const o = options || {};
    const slots = listExternalSlots(o.state, o.frozen);
    const startFrame = Math.max(0, Math.round(Number(o.startFrame) || 0));
    const prefix = {};
    const failed = [];
    let rendered = 0;
    for (let k = 0; k < slots.length; k += 1) {
      const { stripId, slotIndex, slot } = slots[k];
      const report = (frac) => { if (typeof o.onProgress === "function") o.onProgress((k + frac) / slots.length, slot); };
      const renderer = MixEngine.createMixRenderer({
        state: o.state,
        sources: o.sources,
        sampleRate: o.sampleRate,
        frozen: o.frozen,
        prefix: Object.assign({}, prefix),
        tap: { stripId, slotIndex },
        forceAudible: [stripId]
      });
      const dry = await MixEngine.renderTimeline({ renderer, startFrame, frames: o.frames, onProgress: (f) => report(f * 0.4) });
      let wetL = dry.left;
      let wetR = dry.right;
      try {
        if (!o.client) throw new Error("The audio bridge is not connected.");
        if (!slot.plugin || !slot.plugin.path) throw new Error("No plugin chosen for this slot.");
        const wet = await o.client.processAudio({
          plugin: slot.plugin,
          sampleRate: o.sampleRate,
          left: dry.left,
          right: dry.right,
          onProgress: (f) => report(0.4 + f * 0.6)
        });
        const mix = Math.min(1, Math.max(0, Number(slot.wetDry ?? 100) / 100));
        if (mix >= 0.999) {
          wetL = wet.left;
          wetR = wet.right;
        } else {
          wetL = new Float32Array(dry.left.length);
          wetR = new Float32Array(dry.left.length);
          for (let i = 0; i < wetL.length; i += 1) {
            wetL[i] = dry.left[i] * (1 - mix) + wet.left[i] * mix;
            wetR[i] = dry.right[i] * (1 - mix) + wet.right[i] * mix;
          }
        }
        rendered += 1;
      } catch (err) {
        failed.push({ stripId, slotId: slot.id, name: (slot.plugin && slot.plugin.name) || slot.name || "VST3", error: err && err.message ? err.message : String(err) });
      }
      prefix[stripId] = { audio: startFrame > 0 ? windowSource(wetL, wetR, startFrame) : [wetL, wetR], slots: slotIndex + 1 };
      report(1);
    }
    return { prefix, rendered, failed, total: slots.length, window: { start: startFrame, end: startFrame + (o.frames || 0) } };
  }

  /**
   * The export's VST3 slots, streamed: each slot's input (a MixEngine tap) goes through the plugin a second
   * at a time, in step with the mix, so a three-hour session never holds a slot's audio whole. The chunks,
   * the final flush and the wet / dry mix are renderExternalFx's, so the result is the same sample for
   * sample. Plugin sessions open on the first fill.
   *   options: { state, sources, sampleRate, frozen, frames, client, bypass: Set of slot ids to pass dry }
   *   -> { prefix (for createMixRenderer), nodes, prepare(renderer, frames), close() }
   */
  function createStreamedExternalFx(options) {
    const o = options || {};
    const total = Math.max(0, Math.round(Number(o.frames) || 0));
    const slots = listExternalSlots(o.state, o.frozen);
    const prefix = {};
    const nodes = [];
    slots.forEach(({ stripId, slotIndex, slot }) => {
      const deps = Object.assign({}, prefix);
      const tap = MixEngine.createMixRenderer({
        state: o.state,
        sources: o.sources,
        sampleRate: o.sampleRate,
        frozen: o.frozen,
        prefix: deps,
        tap: { stripId, slotIndex },
        forceAudible: [stripId]
      });
      tap.seek(0);
      const mix = Math.min(1, Math.max(0, Number(slot.wetDry ?? 100) / 100));
      const bypass = Boolean(o.bypass && o.bypass.has(slot.id));
      const chunks = [];   // finished output, timeline order
      let firstFrame = 0;  // timeline frame of chunks[0][0]
      let haveTo = 0;      // output frames finished
      let fed = 0;         // dry frames sent to the plugin
      const dryWaiting = []; // dry frames sent but not yet matched by the plugin's output (wet / dry mix)
      let session = null;
      let closed = false;
      const depNodes = () => nodes.filter((n) => deps[n.stripId] && deps[n.stripId].audio === n);

      async function renderDry(n) {
        const end = tap.engineEndFor(n);
        for (const d of depNodes()) await d.fillTo(end - tap.stripLag(d.stripId));
        const L = new Float32Array(n);
        const R = new Float32Array(n);
        tap.renderInto(L, R, 0, n);
        return { L, R };
      }

      function pushOutput(L, R) {
        if (L.length) {
          chunks.push({ L, R });
          haveTo += L.length;
        }
      }

      const node = {
        provider: true,
        stripId,
        slotId: slot.id,
        async fillTo(end) {
          const want = Math.min(end, total);
          while (haveTo < want) {
            if (fed >= total) throw new Error(`VST3 "${slot.name || "plugin"}" ended before frame ${want}.`);
            const n = Math.min(CHUNK_FRAMES, total - fed);
            const last = fed + CHUNK_FRAMES >= total;
            const dry = await renderDry(n);
            fed += n;
            if (bypass) {
              pushOutput(dry.L, dry.R);
              continue;
            }
            if (!session) {
              if (closed) throw new Error("The VST3 stream was closed.");
              if (!o.client) throw new Error("The audio bridge is not connected.");
              if (!slot.plugin || !slot.plugin.path) throw new Error("No plugin chosen for this slot.");
              session = await o.client.openStream({ plugin: slot.plugin, sampleRate: o.sampleRate });
            }
            dryWaiting.push({ L: dry.L, R: dry.R, at: 0 });
            const wet = await session.process(dry.L, dry.R, last);
            // the plugin's output is aligned with its input: match it with the dry frames, oldest first
            const outL = new Float32Array(wet.left.length);
            const outR = new Float32Array(wet.left.length);
            for (let i = 0; i < wet.left.length; i += 1) {
              while (dryWaiting.length && dryWaiting[0].at >= dryWaiting[0].L.length) dryWaiting.shift();
              const d = dryWaiting[0];
              const dl = d ? d.L[d.at] : 0;
              const dr = d ? d.R[d.at] : 0;
              if (d) d.at += 1;
              if (mix >= 0.999) {
                outL[i] = wet.left[i];
                outR[i] = wet.right[i];
              } else {
                outL[i] = dl * (1 - mix) + wet.left[i] * mix;
                outR[i] = dr * (1 - mix) + wet.right[i] * mix;
              }
            }
            pushOutput(outL, outR);
          }
        },
        // Several renderers may read a slot (the mix, and the tap of a later VST3 slot), each at its own
        // position: chunks stay until release() says every reader has passed them.
        read(at, n, L, R) {
          let k = 0;
          let start = firstFrame;
          for (let i = 0; i < n; i += 1) {
            const f = at + i;
            if (f < 0 || f >= total) { L[i] = 0; R[i] = 0; continue; }
            while (k < chunks.length && f >= start + chunks[k].L.length) {
              start += chunks[k].L.length;
              k += 1;
            }
            const c = chunks[k];
            if (!c || f < start) throw new Error(`VST3 "${slot.name || "plugin"}": frame ${f} was not ready.`);
            L[i] = c.L[f - start];
            R[i] = c.R[f - start];
          }
        },
        /** Drops the audio before timeline frame `frame` (no reader needs it any more). */
        release(frame) {
          while (chunks.length && frame >= firstFrame + chunks[0].L.length) {
            firstFrame += chunks[0].L.length;
            chunks.shift();
          }
        },
        /** True when this slot's input reads `other` (an earlier slot). */
        readsFrom(other) {
          return Boolean(deps[other.stripId] && deps[other.stripId].audio === other);
        },
        /** The earliest timeline frame of `stripId` this slot's input will still read. */
        readPosition(stripId) {
          return tap.enginePosition - tap.stripLag(stripId);
        },
        async close() {
          closed = true;
          if (session) await session.close();
        }
      };
      prefix[stripId] = { audio: node, slots: slotIndex + 1 };
      nodes.push(node);
    });
    return {
      prefix,
      nodes,
      /** Fill every slot's stream far enough for the renderer's next `frames` (call before renderInto). */
      async prepare(renderer, frames) {
        const end = renderer.engineEndFor(frames);
        for (const nd of nodes) await nd.fillTo(end - renderer.stripLag(nd.stripId));
        // keep only what the mix or a later slot's input still has to read
        for (const nd of nodes) {
          let oldest = renderer.enginePosition - renderer.stripLag(nd.stripId);
          for (const other of nodes) if (other !== nd && other.readsFrom(nd)) oldest = Math.min(oldest, other.readPosition(nd.stripId));
          nd.release(oldest);
        }
      },
      async close() {
        for (const nd of nodes) await nd.close();
      }
    };
  }

  /** A new rack slot for a plugin found by scan() (and, ideally, described once to capture its state). */
  function createVst3Slot(plugin, description) {
    const d = description || {};
    return {
      id: `fx-vst3-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
      type: "vst3",
      name: d.name || plugin.name || "VST3 Plugin",
      enabled: true,
      wetDry: 100,
      // Audio comes back from the bridge already aligned, so the slot adds no latency of its own.
      params: { latencySamples: 0 },
      plugin: { path: plugin.path, name: d.name || plugin.name || "", manufacturer: d.manufacturer || "", state: d.state || "", params: {} }
    };
  }

  /** Something that changes whenever a re-render of the VST3 slots is needed (cheap cache key for preview). */
  function projectFingerprint(state, frames) {
    const pick = { tracks: state.tracks, buses: state.buses, masterTrack: state.masterTrack, clips: state.clips, automationClips: state.automationClips, frames };
    const text = JSON.stringify(pick);
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `${text.length}:${(h >>> 0).toString(16)}`;
  }

  return { CHUNK_FRAMES, createVst3Client, listExternalSlots, renderExternalFx, createStreamedExternalFx, windowSource, createVst3Slot, projectFingerprint };
});
