// VST3 slots (public/js/live-stream-vst3.js): audio that reaches a VST3 slot is streamed to the bridge and
// comes back as that strip's pre-rendered prefix. The bridge is replaced here by a fake transport that
// behaves like a plugin with latency (returns less than it is given until the last chunk).
const test = require("node:test");
const assert = require("node:assert/strict");
const Dsp = require("../public/js/live-stream-dsp");
const Engine = require("../public/js/live-stream-daw-engine");
const Schema = require("../public/js/live-stream-schema");
const Mixer = require("../public/js/live-stream-mixer");
const Mix = require("../public/js/live-stream-mix-engine");
const Vst3 = require("../public/js/live-stream-vst3");

const SR = 48000;

function tone(n, hz, amp) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i += 1) a[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR);
  return a;
}
function maxDiff(a, b) {
  let m = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

// A bridge whose "plugin" multiplies by `gain` and holds `latency` frames back until the last chunk.
function fakeBridge({ gain = 1, latency = 0, failOn = null } = {}) {
  const sessions = new Map();
  const log = [];
  let nextSession = 1;
  return {
    log,
    sessions,
    request(op, fields) {
      log.push([op, fields]);
      if (op === "vst3-open") {
        if (failOn === "open") return Promise.reject(new Error("That plugin is not in a VST3 folder this bridge is allowed to load from."));
        const id = `vst-${nextSession++}`;
        sessions.set(id, { held: [], fields });
        return Promise.resolve({ ok: true, session: id, plugin: { name: "Fake", latencySamples: latency } });
      }
      if (op === "vst3-close") {
        sessions.delete(fields.session);
        return Promise.resolve({ ok: true, closed: true });
      }
      if (op === "vst3-status") return Promise.resolve({ ok: true, vst3: { available: true, folders: [] } });
      if (op === "vst3-scan") return Promise.resolve({ ok: true, plugins: [{ path: "C:/VST3/Fake.vst3", name: "Fake" }] });
      if (op === "vst3-describe" || op === "vst3-editor") return Promise.resolve({ ok: true, plugin: { name: "Fake", state: "AQI=", parameters: [] } });
      return Promise.reject(new Error("unknown op " + op));
    },
    binaryRequest(header, bytes) {
      const s = sessions.get(header.session);
      if (!s) return Promise.reject(new Error("That plugin session is not open."));
      if (failOn === "process") return Promise.reject(new Error("The plugin crashed."));
      const input = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      for (let i = 0; i < input.length; i += 1) s.held.push(input[i] * gain);
      const keep = header.last ? 0 : latency * 2;
      const out = Float32Array.from(s.held.splice(0, Math.max(0, s.held.length - keep)));
      return Promise.resolve(new Uint8Array(out.buffer));
    }
  };
}

function project(seconds = 0.5) {
  const state = Engine.createInitialState();
  state.masterTrack.fxRack = [];
  state.tracks.forEach((t) => { t.fxRack = []; });
  const n = Math.round(SR * seconds);
  const ch1 = tone(n, 220, 0.3);
  const ch2 = tone(n, 330, 0.2);
  Engine.addSource(state, { id: "src", name: "take", duration: seconds, hasTwoTracks: true });
  Engine.appendClip(state, { sourceId: "src", crossfadePrevSec: 0 });
  Object.assign(state.clips[0], { fadeInSec: 0, fadeOutSec: 0, gainDb: 0 });
  return { state, sources: { src: { hasTwoTracks: true, ch1: [ch1], ch2: [ch2] } }, n };
}
const fx = (type, params) => Dsp.createDefaultFxSlot(type, Object.assign({ enabled: true }, params || {}));
function mix(p, prefix) {
  const r = Mix.createMixRenderer({ state: p.state, sources: p.sources, sampleRate: SR, prefix: prefix || {} });
  r.seek(0);
  return Object.assign(r.render(p.n), { renderer: r });
}

test("a VST3 slot is stored in the project with its plugin and state", () => {
  const slot = Vst3.createVst3Slot({ path: "C:/VST3/Fake.vst3", name: "Fake" }, { name: "Fake Comp", manufacturer: "ACME", state: "AQI=" });
  assert.equal(slot.type, "vst3");
  const state = Engine.createInitialState();
  state.tracks[0].fxRack = [fx("eq"), slot];
  const loaded = Engine.createInitialState();
  Engine.importProjectManifest(loaded, JSON.parse(JSON.stringify(Engine.exportProjectManifest(state))));
  const kept = loaded.tracks[0].fxRack[1];
  assert.equal(kept.type, "vst3");
  assert.deepEqual(kept.plugin, slot.plugin);
  assert.equal(Schema.DAW_PROJECT_VERSION, 4);
  assert.deepEqual(Vst3.listExternalSlots(loaded).map((s) => [s.stripId, s.slotIndex]), [["track-1", 1]]);
  loaded.tracks[0].fxRack[1].enabled = false;
  assert.equal(Vst3.listExternalSlots(loaded).length, 0);
});

test("audio goes through the plugin in chunks and comes back whole and aligned, whatever its latency", async () => {
  const left = tone(100000, 440, 0.4);
  const right = tone(100000, 550, 0.3);
  for (const latency of [0, 300, 60000]) {
    const bridge = fakeBridge({ gain: 0.5, latency });
    const client = Vst3.createVst3Client(bridge);
    const progress = [];
    const out = await client.processAudio({ plugin: { path: "C:/VST3/Fake.vst3", state: "AQI=" }, sampleRate: SR, left, right, onProgress: (f) => progress.push(f) });
    assert.equal(out.frames, 100000, `all frames back (latency ${latency})`);
    let worst = 0;
    for (let i = 0; i < left.length; i += 1) worst = Math.max(worst, Math.abs(out.left[i] - left[i] * 0.5), Math.abs(out.right[i] - right[i] * 0.5));
    assert.ok(worst < 1e-7, `aligned (latency ${latency}): ${worst}`);
    assert.equal(progress[progress.length - 1], 1);
    assert.equal(bridge.sessions.size, 0, "the session is closed afterwards");
    const open = bridge.log.find((l) => l[0] === "vst3-open")[1];
    assert.equal(open.state, "AQI=");
    assert.equal(open.sampleRate, SR);
  }
  // the session is closed even when the plugin dies half way
  const dying = fakeBridge({ failOn: "process" });
  await assert.rejects(Vst3.createVst3Client(dying).processAudio({ plugin: { path: "x.vst3" }, left, right }), /crashed/);
  assert.equal(dying.sessions.size, 0);
});

test("the mix with a VST3 slot is the mix with that effect applied at that point in the chain", async () => {
  const p = project();
  const slot = Vst3.createVst3Slot({ path: "C:/VST3/Fake.vst3", name: "Fake" });
  // before the plugin: EQ; after it: a compressor (level-dependent, so the order matters)
  p.state.tracks[0].fxRack = [fx("eq", { b3k5: 4 }), slot, fx("compressor", { threshold: -30, ratio: 4 })];
  const res = await Vst3.renderExternalFx({ state: p.state, sources: p.sources, sampleRate: SR, frames: p.n, client: Vst3.createVst3Client(fakeBridge({ gain: 0.25, latency: 777 })) });
  assert.equal(res.rendered, 1);
  assert.deepEqual(res.failed, []);
  assert.equal(res.prefix["track-1"].slots, 2);
  const withPlugin = mix(p, res.prefix);
  assert.deepEqual(withPlugin.renderer.unrendered, []);

  // the same chain with the plugin's effect (x0.25) done by a clip-independent stand-in: a second EQ slot
  // cannot scale, so compare against scaling the signal that reaches the compressor instead
  const tap = Mix.createMixRenderer({ state: p.state, sources: p.sources, sampleRate: SR, tap: { stripId: "track-1", slotIndex: 1 }, forceAudible: ["track-1"] });
  tap.seek(0);
  const pre = tap.render(p.n);
  const scaled = { "track-1": { audio: [pre.left.map((v) => v * 0.25), pre.right.map((v) => v * 0.25)], slots: 2 } };
  const expected = mix(p, scaled);
  assert.ok(maxDiff(withPlugin.left, expected.left) < 1e-6, `diff ${maxDiff(withPlugin.left, expected.left)}`);

  // and it is not what you get without the plugin
  const without = mix(p);
  assert.equal(without.renderer.unrendered.length, 1, "an unrendered VST3 slot is reported");
  assert.ok(maxDiff(withPlugin.left, without.left) > 0.01);
});

test("wet/dry on a VST3 slot, two plugins in one rack, and a plugin on a bus", async () => {
  const p = project();
  const a = Vst3.createVst3Slot({ path: "C:/VST3/A.vst3", name: "A" });
  const b = Vst3.createVst3Slot({ path: "C:/VST3/B.vst3", name: "B" });
  a.wetDry = 50;                                     // half dry + half (x0.5) = x0.75
  p.state.tracks[0].fxRack = [a, b];                 // then x0.5 again
  p.state.tracks[1].mute = true;
  const bridge = fakeBridge({ gain: 0.5, latency: 64 });
  const res = await Vst3.renderExternalFx({ state: p.state, sources: p.sources, sampleRate: SR, frames: p.n, client: Vst3.createVst3Client(bridge) });
  assert.equal(res.rendered, 2);
  assert.equal(res.prefix["track-1"].slots, 2);
  const out = mix(p, res.prefix);
  const src = p.sources.src.ch1[0];
  let worst = 0;
  for (let i = 0; i < p.n; i += 1) worst = Math.max(worst, Math.abs(out.left[i] - src[i] * 0.75 * 0.5));
  assert.ok(worst < 1e-6, `two plugins in series ${worst}`);

  // on a bus: both tracks feed it, the plugin halves the sum
  const q = project();
  const bus = Mixer.addBus(q.state);
  Mixer.setOutput(q.state, "track-1", bus.id);
  Mixer.setOutput(q.state, "track-2", bus.id);
  bus.fxRack = [Vst3.createVst3Slot({ path: "C:/VST3/A.vst3", name: "A" })];
  const busRes = await Vst3.renderExternalFx({ state: q.state, sources: q.sources, sampleRate: SR, frames: q.n, client: Vst3.createVst3Client(fakeBridge({ gain: 0.5 })) });
  const busOut = mix(q, busRes.prefix);
  worst = 0;
  for (let i = 0; i < q.n; i += 1) worst = Math.max(worst, Math.abs(busOut.left[i] - (q.sources.src.ch1[0][i] + q.sources.src.ch2[0][i]) * 0.5));
  assert.ok(worst < 1e-6, `plugin on a bus ${worst}`);
});

test("a plugin that cannot be rendered is bypassed and reported, never silently dropped", async () => {
  const p = project();
  p.state.tracks[0].fxRack = [Vst3.createVst3Slot({ path: "C:/Elsewhere/Evil.vst3", name: "Evil" })];
  const plain = mix(Object.assign({}, p, { state: Object.assign({}, p.state, { tracks: p.state.tracks.map((t) => Object.assign({}, t, { fxRack: [] })) }) }));

  for (const client of [null, Vst3.createVst3Client(fakeBridge({ failOn: "open" })), Vst3.createVst3Client(fakeBridge({ failOn: "process" }))]) {
    const res = await Vst3.renderExternalFx({ state: p.state, sources: p.sources, sampleRate: SR, frames: p.n, client });
    assert.equal(res.rendered, 0);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].name, "Evil");
    assert.ok(res.failed[0].error.length > 5);
    assert.ok(maxDiff(mix(p, res.prefix).left, plain.left) < 1e-6, "bypassed = the dry signal");
  }
  const noPlugin = project();
  noPlugin.state.tracks[0].fxRack = [Object.assign(Vst3.createVst3Slot({ path: "", name: "" }), { plugin: null })];
  const res = await Vst3.renderExternalFx({ state: noPlugin.state, sources: noPlugin.sources, sampleRate: SR, frames: noPlugin.n, client: Vst3.createVst3Client(fakeBridge()) });
  assert.match(res.failed[0].error, /No plugin chosen/);
});

test("the fingerprint changes when anything that affects the render changes", () => {
  const p = project();
  const a = Vst3.projectFingerprint(p.state, p.n);
  assert.equal(Vst3.projectFingerprint(p.state, p.n), a);
  p.state.tracks[0].gain = 90;
  const b = Vst3.projectFingerprint(p.state, p.n);
  assert.notEqual(a, b);
  p.state.selectedTrackId = "track-2";                // selection does not
  assert.equal(Vst3.projectFingerprint(p.state, p.n), b);
  assert.notEqual(Vst3.projectFingerprint(p.state, p.n + 1), b);
});

// A stateful "plugin" (a one-pole low-pass carried across chunks, then a gain), with the bridge's latency
// contract: aligned output, `latency` frames held back until the last chunk flushes them.
function statefulBridge({ latency = 0 } = {}) {
  const sessions = new Map();
  let next = 1;
  return {
    sessions,
    request(op, fields) {
      if (op === "vst3-open") {
        const id = `s${next++}`;
        const a = 0.2 + (fields.path.length % 7) / 10;
        sessions.set(id, { a, yl: 0, yr: 0, held: [] });
        return Promise.resolve({ ok: true, session: id, plugin: { name: fields.path, latencySamples: latency } });
      }
      if (op === "vst3-close") { sessions.delete(fields.session); return Promise.resolve({ ok: true }); }
      if (op === "vst3-describe") return Promise.resolve({ ok: true, plugin: { name: "Fake", state: "" } });
      return Promise.reject(new Error("unknown op " + op));
    },
    binaryRequest(header, bytes) {
      const s = sessions.get(header.session);
      const x = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      for (let i = 0; i < x.length; i += 2) {
        s.yl = s.a * s.yl + (1 - s.a) * x[i];
        s.yr = s.a * s.yr + (1 - s.a) * x[i + 1];
        s.held.push(Math.fround(s.yl * 1.3), Math.fround(s.yr * 0.9));
      }
      const keep = header.last ? 0 : latency * 2;
      const out = Float32Array.from(s.held.splice(0, Math.max(0, s.held.length - keep)));
      return Promise.resolve(new Uint8Array(out.buffer));
    }
  };
}

test("the export's streamed VST3 slots equal the pre-rendered ones, sample for sample", async () => {
  const seconds = 3.3; // three 1-second plugin chunks and a part
  const p = project(seconds);
  const vst = (name, wetDry) => Object.assign(Vst3.createVst3Slot({ path: `C:/VST3/${name}.vst3`, name }), { wetDry });
  p.state.tracks[0].fxRack = [fx("eq"), vst("Alpha", 100), fx("compressor"), vst("Beta", 60), fx("limiter")];
  p.state.masterTrack.fxRack = [fx("eq"), vst("Master", 100)];
  const frames = Math.round(seconds * SR) + SR;

  const pre = await Vst3.renderExternalFx({ state: p.state, sources: p.sources, sampleRate: SR, frames, client: Vst3.createVst3Client(statefulBridge({ latency: 300 })) });
  assert.equal(pre.failed.length, 0);
  const ra = Mix.createMixRenderer({ state: p.state, sources: p.sources, sampleRate: SR, prefix: pre.prefix });
  ra.seek(0);

  const bridge = statefulBridge({ latency: 300 });
  const streamed = Vst3.createStreamedExternalFx({ state: p.state, sources: p.sources, sampleRate: SR, frames, client: Vst3.createVst3Client(bridge) });
  assert.deepEqual(Object.keys(streamed.prefix).sort(), ["master", "track-1"]);
  const rb = Mix.createMixRenderer({ state: p.state, sources: p.sources, sampleRate: SR, prefix: streamed.prefix });
  rb.seek(0);

  const total = frames + 4000;
  const a = { L: new Float32Array(total), R: new Float32Array(total) };
  const b = { L: new Float32Array(total), R: new Float32Array(total) };
  for (let done = 0; done < total; done += 70001) {
    const n = Math.min(70001, total - done);
    ra.renderInto(a.L, a.R, done, n);
    await streamed.prepare(rb, n);
    rb.renderInto(b.L, b.R, done, n);
  }
  let first = -1;
  for (let i = 0; i < total && first < 0; i += 1) if (a.L[i] !== b.L[i] || a.R[i] !== b.R[i]) first = i;
  assert.equal(first, -1, `first difference at ${first}`);
  assert.ok(maxDiff(a.L, new Float32Array(total)) > 0.01, "not silence");
  assert.equal(bridge.sessions.size, 3, "one plugin session per slot while streaming");
  await streamed.close();
  assert.equal(bridge.sessions.size, 0, "closed afterwards");
});

test("a streamed VST3 slot that is bypassed passes its input through, like the pre-render's fallback", async () => {
  const p = project(1.2);
  const slot = Object.assign(Vst3.createVst3Slot({ path: "C:/VST3/Gone.vst3", name: "Gone" }), { wetDry: 100 });
  p.state.tracks[1].fxRack = [fx("eq"), slot];
  const frames = Math.round(1.2 * SR) + SR;
  const pre = await Vst3.renderExternalFx({ state: p.state, sources: p.sources, sampleRate: SR, frames, client: null });
  assert.equal(pre.failed.length, 1);
  const ra = Mix.createMixRenderer({ state: p.state, sources: p.sources, sampleRate: SR, prefix: pre.prefix });
  ra.seek(0);
  const streamed = Vst3.createStreamedExternalFx({ state: p.state, sources: p.sources, sampleRate: SR, frames, client: null, bypass: new Set([slot.id]) });
  const rb = Mix.createMixRenderer({ state: p.state, sources: p.sources, sampleRate: SR, prefix: streamed.prefix });
  rb.seek(0);
  await streamed.prepare(rb, frames);
  const x = ra.render(frames);
  const y = rb.render(frames);
  assert.equal(maxDiff(x.left, y.left), 0);
  assert.equal(maxDiff(x.right, y.right), 0);
});
