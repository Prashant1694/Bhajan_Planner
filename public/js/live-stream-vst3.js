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

  /**
   * Pre-renders every VST3 slot. Returns { prefix, rendered, failed: [{ stripId, slotId, name, error }] };
   * pass `prefix` to MixEngine.createMixRenderer / renderTimeline. A slot that fails (plugin missing,
   * bridge gone, crash) is bypassed and reported, never silently dropped.
   */
  async function renderExternalFx(options) {
    const o = options || {};
    const slots = listExternalSlots(o.state, o.frozen);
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
      const dry = await MixEngine.renderTimeline({ renderer, frames: o.frames, onProgress: (f) => report(f * 0.4) });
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
      prefix[stripId] = { audio: [wetL, wetR], slots: slotIndex + 1 };
      report(1);
    }
    return { prefix, rendered, failed, total: slots.length };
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

  return { CHUNK_FRAMES, createVst3Client, listExternalSlots, renderExternalFx, createVst3Slot, projectFingerprint };
});
