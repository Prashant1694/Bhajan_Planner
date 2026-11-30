// Mixer model (public/js/live-stream-mixer.js) and mix engine (public/js/live-stream-mix-engine.js):
// routing rules, delay compensation, automation, and that the rendered audio is what the model says.
const test = require("node:test");
const assert = require("node:assert/strict");
const { speedFloor } = require("./helpers/bench");
const Dsp = require("../public/js/live-stream-dsp");
const Fx = require("../public/js/live-stream-fx-core");
const Engine = require("../public/js/live-stream-daw-engine");
const Schema = require("../public/js/live-stream-schema");
const Mixer = require("../public/js/live-stream-mixer");
const Mix = require("../public/js/live-stream-mix-engine");

const SR = 48000;

function tone(n, hz, amp, phase = 0) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i += 1) a[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR + phase);
  return a;
}
function noise(n, seed, amp = 0.3) {
  const a = new Float32Array(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i += 1) {
    x = (x * 1664525 + 1013904223) >>> 0;
    a[i] = (x / 4294967296 - 0.5) * 2 * amp;
  }
  return a;
}
function rms(a, from = 0, to = a.length) {
  let s = 0;
  for (let i = from; i < to; i += 1) s += a[i] * a[i];
  return Math.sqrt(s / Math.max(1, to - from));
}
function maxDiff(a, b, from = 0, to = Math.min(a.length, b.length)) {
  let m = 0;
  for (let i = from; i < to; i += 1) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

// A two-track recording on the spine (CH1 -> track-1, CH2 -> track-2), racks empty, no fades.
function project(seconds = 1, ch1, ch2) {
  const state = Engine.createInitialState();
  state.masterTrack.fxRack = [];
  state.tracks.forEach((t) => { t.fxRack = []; });
  const n = Math.round(SR * seconds);
  const a = ch1 || tone(n, 220, 0.3);
  const b = ch2 || tone(n, 330, 0.2, 1);
  Engine.addSource(state, { id: "src", name: "take", duration: seconds, hasTwoTracks: true });
  Engine.appendClip(state, { sourceId: "src", crossfadePrevSec: 0 });
  Object.assign(state.clips[0], { fadeInSec: 0, fadeOutSec: 0, gainDb: 0 });
  return { state, sources: { src: { hasTwoTracks: true, ch1: [a], ch2: [b] } }, ch1: a, ch2: b, n };
}
function render(p, frames, extra) {
  const r = Mix.createMixRenderer(Object.assign({ state: p.state, sources: p.sources, sampleRate: SR }, extra || {}));
  r.seek(0);
  return Object.assign(r.render(frames || p.n), { renderer: r });
}
function slot(type, params, more) {
  return Object.assign(Dsp.createDefaultFxSlot(type, Object.assign({ enabled: true }, params || {})), more || {});
}

// ---- model ---------------------------------------------------------------------------------------------

test("a new project routes every track to the master, and old projects migrate to format 4", () => {
  const state = Engine.createInitialState();
  const check = Mixer.validateRouting(state);
  assert.equal(check.ok, true);
  assert.equal(check.order[check.order.length - 1], "master");
  assert.equal(Schema.DAW_PROJECT_VERSION, 4);

  const v3 = Engine.exportProjectManifest(state);
  v3.schemaVersion = 3;
  delete v3.buses;
  delete v3.automationClips;
  const migrated = Schema.migrateDawProject(v3);
  assert.equal(migrated.manifest.schemaVersion, 4);
  assert.deepEqual(migrated.manifest.buses, []);
  assert.deepEqual(migrated.manifest.automationClips, []);
});

test("buses, sends, sidechains, strip settings and automation clips survive save, load and undo", () => {
  const state = Engine.createInitialState();
  const bus = Mixer.addBus(state, { name: "Reverb Return" });
  Engine.addTrackFx(state, bus.id, "reverb");
  assert.equal(Mixer.addSend(state, "track-1", bus.id, { levelDb: -9 }).ok, true);
  assert.equal(Mixer.setOutput(state, "track-2", bus.id).ok, true);
  const comp = Engine.addTrackFx(state, "track-2", "compressor");
  assert.equal(Mixer.setSidechain(state, "track-2", comp.id, "track-1").ok, true);
  Mixer.setStrip(state, "track-1", { faderDb: -3, postPan: 20, stereoSeparation: -40 });
  const clip = Mixer.addAutomationClip(state, { ownerId: bus.id, param: "faderDb" }, [{ t: 0, v: 0 }, { t: 2, v: -12 }]);
  assert.ok(clip);

  const loaded = Engine.createInitialState();
  Engine.importProjectManifest(loaded, JSON.parse(JSON.stringify(Engine.exportProjectManifest(state))));
  assert.equal(loaded.buses.length, 1);
  assert.equal(loaded.buses[0].fxRack[0].type, "reverb");
  assert.equal(loaded.tracks[0].sends[0].levelDb, -9);
  assert.equal(loaded.tracks[1].outputTo, bus.id);
  assert.equal(loaded.tracks[1].fxRack.find((s) => s.type === "compressor").sidechainFrom, "track-1");
  assert.equal(loaded.tracks[0].faderDb, -3);
  assert.equal(loaded.automationClips[0].points.length, 2);
  assert.equal(Mixer.validateRouting(loaded).ok, true);

  Mixer.removeBus(state, bus.id);
  assert.equal(state.buses.length, 0);
  assert.equal(state.tracks[1].outputTo, "master");
  assert.equal(state.tracks[0].sends.length, 0);
  assert.equal(state.automationClips.length, 0);
  Engine.undo(state);
  assert.equal(state.buses.length, 1);
  assert.equal(state.tracks[1].outputTo, bus.id);
  assert.equal(state.automationClips.length, 1);
});

test("routing that would loop, or that targets a track, is refused", () => {
  const state = Engine.createInitialState();
  const a = Mixer.addBus(state, { name: "A" });
  const b = Mixer.addBus(state, { name: "B" });
  assert.equal(Mixer.setOutput(state, a.id, b.id).ok, true);
  assert.equal(Mixer.setOutput(state, b.id, a.id).code, "cycle");
  assert.equal(Mixer.addSend(state, b.id, a.id).code, "cycle");
  assert.equal(Mixer.setOutput(state, "track-1", "track-2").code, "track_destination");
  assert.equal(Mixer.addSend(state, "track-1", "track-2").code, "track_destination");

  // Sidechain loops count too: track-1 feeds bus A, so bus A cannot key a compressor on track-1.
  Mixer.setOutput(state, "track-1", a.id);
  const comp = Engine.addTrackFx(state, "track-1", "compressor");
  assert.equal(Mixer.setSidechain(state, "track-1", comp.id, a.id).code, "cycle");
  const eq = Engine.addTrackFx(state, "track-1", "eq");
  assert.equal(Mixer.setSidechain(state, "track-1", eq.id, "track-2").code, "no_sidechain");

  // A hand-edited project with a loop is reported, not rendered.
  state.buses[1].outputTo = a.id;
  const check = Mixer.validateRouting(state);
  assert.equal(check.ok, false);
  assert.equal(check.errors[0].code, "cycle");
  assert.throws(() => Mix.createMixRenderer({ state, sources: {}, sampleRate: SR }).seek(0), /loops back/);
});

test("a rack holds at most ten effects", () => {
  const state = Engine.createInitialState();
  state.tracks[0].fxRack = [];
  for (let i = 0; i < 10; i += 1) assert.ok(Engine.addTrackFx(state, "track-1", "filter"));
  assert.equal(Engine.addTrackFx(state, "track-1", "filter"), null);
  assert.equal(Mixer.canAddFx(state.tracks[0]), false);
});

test("delay compensation lines every path up again", () => {
  const state = Engine.createInitialState();
  state.masterTrack.fxRack = [];
  state.tracks[0].fxRack = [slot("limiter")];                       // 126 samples late
  state.tracks[1].fxRack = [];
  const bus = Mixer.addBus(state);
  bus.fxRack = [slot("eq", { linearPhase: 1 })];                     // 256 samples late
  Mixer.setOutput(state, "track-2", bus.id);
  const pdc = Mixer.computeDelayCompensation(state, SR);
  assert.equal(pdc.ok, true);
  const delayOf = (from, to) => pdc.edges.find((e) => e.from === from && e.to === to).delay;
  assert.equal(pdc.outLag.get("track-1"), 126);
  assert.equal(pdc.outLag.get(bus.id), 256);
  assert.equal(delayOf("track-1", "master"), 130);                   // waits for the slower bus path
  assert.equal(delayOf(bus.id, "master"), 0);
  assert.equal(pdc.totalLatency, 256);

  // A sidechain into the second slot of a rack is aligned with the audio reaching that slot.
  state.tracks[1].fxRack = [slot("saturation", { hq: 1 }), slot("compressor", {}, { sidechainFrom: "track-1" })];
  const pdc2 = Mixer.computeDelayCompensation(state, SR);
  const side = pdc2.edges.find((e) => e.kind === "sidechain");
  assert.equal(pdc2.inLag.get("track-2"), 126 - 32);                 // the track waits for its key
  assert.equal(side.delay, 0);
});

test("automation clips: shapes, clamping, and precedence over the old lanes", () => {
  const clip = { points: [{ t: 0, v: 0 }, { t: 1, v: 10, shape: "hold" }, { t: 2, v: 20, shape: "smooth" }, { t: 3, v: 0, tension: 1 }, { t: 4, v: 10 }] };
  assert.equal(Mixer.evaluateClip(clip, -1), 0);
  assert.equal(Mixer.evaluateClip(clip, 0.5), 5);
  assert.equal(Mixer.evaluateClip(clip, 1.9), 10);
  assert.equal(Mixer.evaluateClip(clip, 2.5), 10);
  assert.ok(Mixer.evaluateClip(clip, 3.5) < 2);                      // tension bends the line late
  assert.equal(Mixer.evaluateClip(clip, 9), 10);

  const state = Engine.createInitialState();
  Engine.addAutomationPoint(state, "track-1", "gain", 0, 100);
  Engine.addAutomationPoint(state, "track-1", "gain", 1, 0);
  let bindings = Mixer.compileAutomation(state);
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].at(0.5), 50);
  Mixer.addAutomationClip(state, { ownerId: "track-1", param: "gain" }, [{ t: 0, v: 80 }, { t: 1, v: 999 }]);
  bindings = Mixer.compileAutomation(state);
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].at(0), 80);
  assert.equal(bindings[0].at(1), 180);                               // clamped to the parameter's range
  assert.equal(Mixer.addAutomationClip(state, { ownerId: "track-1", param: "nonsense" }), null);
  assert.ok(Mixer.listAutomationTargets(state).some((t) => t.slotId && t.param === "wetDry"));
});

// ---- engine --------------------------------------------------------------------------------------------

test("with nothing in the racks the mix is exactly the sum of the tracks", () => {
  const p = project(1);
  p.state.tracks[0].gain = 80;
  p.state.tracks[1].gain = 50;
  const out = render(p);
  let worst = 0;
  for (let i = 0; i < p.n; i += 1) {
    const want = Math.fround(p.ch1[i] * 0.8 + p.ch2[i] * 0.5);
    worst = Math.max(worst, Math.abs(out.left[i] - want), Math.abs(out.right[i] - want));
  }
  assert.ok(worst < 1e-7, `worst ${worst}`);
});

test("the mix does not depend on how render() calls are split", () => {
  const p = project(1.5);
  p.state.tracks[0].fxRack = [slot("eq"), slot("compressor"), slot("reverb")];
  p.state.tracks[1].fxRack = [slot("limiter")];
  p.state.masterTrack.fxRack = [slot("eq", { linearPhase: 1 }), slot("limiter")];
  const whole = render(p);
  const r = Mix.createMixRenderer({ state: p.state, sources: p.sources, sampleRate: SR });
  r.seek(0);
  const left = new Float32Array(p.n);
  const right = new Float32Array(p.n);
  const sizes = [1, 7, 255, 256, 257, 1000, 4096, 31];
  let done = 0;
  for (let k = 0; done < p.n; k += 1) {
    const n = Math.min(sizes[k % sizes.length], p.n - done);
    r.renderInto(left, right, done, n);
    done += n;
  }
  assert.equal(maxDiff(whole.left, left), 0);
  assert.equal(maxDiff(whole.right, right), 0);
  assert.equal(r.position, p.n);
});

test("a track's rack sounds exactly like the FX core run over the whole file", () => {
  const p = project(1, noise(SR, 5, 0.25), new Float32Array(SR));
  const rack = [slot("eq", { b3k5: 4 }), slot("compressor", { threshold: -24 }), slot("delay")];
  p.state.tracks[0].fxRack = rack;
  const out = render(p);
  let L = new Float32Array(p.ch1);
  let R = new Float32Array(p.ch1);
  const L64 = Float64Array.from(L);
  const R64 = Float64Array.from(R);
  rack.forEach((s) => Fx.createSlotProcessor(s, SR).process(L64, R64, L64.length, null));
  L = Float32Array.from(L64);
  R = Float32Array.from(R64);
  assert.ok(maxDiff(out.left, L) < 1e-6, `left ${maxDiff(out.left, L)}`);
  assert.ok(maxDiff(out.right, R) < 1e-6);
});

test("delay compensation: a click through a slow path and a fast path stays one click", () => {
  const click = new Float32Array(SR / 2);
  click[12000] = 0.25;
  const p = project(0.5, click, new Float32Array(click));
  p.state.tracks[0].fxRack = [slot("limiter", { thresholdDb: -1 })]; // 126 samples of look-ahead, unity gain
  const out = render(p);
  assert.equal(out.renderer.latency, 126);
  let peakAt = 0;
  for (let i = 0; i < out.left.length; i += 1) if (Math.abs(out.left[i]) > Math.abs(out.left[peakAt])) peakAt = i;
  assert.equal(peakAt, 12000);
  assert.ok(Math.abs(out.left[12000] - 0.5) < 1e-3, `sum ${out.left[12000]}`);
  // nothing left over where an uncompensated copy would have landed
  assert.ok(Math.abs(out.left[12000 + 126]) < 1e-3);
});

test("buses, faders and sends add up", () => {
  const p = project(0.5);
  const group = Mixer.addBus(p.state, { name: "Group" });
  const fxBus = Mixer.addBus(p.state, { name: "Return" });
  Mixer.setOutput(p.state, "track-1", group.id);
  Mixer.setStrip(p.state, group.id, { faderDb: -6 });
  Mixer.setOutput(p.state, "track-2", "none");                        // heard only through its sends
  const post = Mixer.addSend(p.state, "track-2", fxBus.id, { levelDb: -12 }).send;
  Mixer.setStrip(p.state, "track-2", { faderDb: -6 });
  const g6 = Math.pow(10, -6 / 20);
  const g12 = Math.pow(10, -12 / 20);
  let out = render(p);
  let want = (i) => p.ch1[i] * g6 + p.ch2[i] * g6 * g12;
  let worst = 0;
  for (let i = 0; i < p.n; i += 1) worst = Math.max(worst, Math.abs(out.left[i] - want(i)));
  assert.ok(worst < 1e-6, `post-fader send ${worst}`);

  Mixer.updateSend(p.state, "track-2", post.id, { pre: true });       // pre-fader: the fader no longer matters
  out = render(p);
  want = (i) => p.ch1[i] * g6 + p.ch2[i] * g12;
  worst = 0;
  for (let i = 0; i < p.n; i += 1) worst = Math.max(worst, Math.abs(out.left[i] - want(i)));
  assert.ok(worst < 1e-6, `pre-fader send ${worst}`);
});

test("mute and solo, including solo on a bus", () => {
  const p = project(0.25);
  p.state.tracks[0].mute = true;
  let out = render(p);
  assert.ok(maxDiff(out.left, p.ch2) < 1e-6);
  p.state.tracks[0].mute = false;
  p.state.tracks[0].solo = true;
  out = render(p);
  assert.ok(maxDiff(out.left, p.ch1) < 1e-6);
  p.state.tracks[0].solo = false;
  const bus = Mixer.addBus(p.state);
  Mixer.setOutput(p.state, "track-2", bus.id);
  bus.solo = true;
  out = render(p);
  assert.ok(maxDiff(out.left, p.ch2) < 1e-6, "only what feeds the soloed bus");
});

test("pan and the post strip", () => {
  const n = SR / 4;
  const state = Engine.createInitialState();
  state.masterTrack.fxRack = [];
  state.tracks.forEach((t) => { t.fxRack = []; });
  const mono = tone(n, 440, 0.4);
  const sl = tone(n, 300, 0.3);
  const srr = tone(n, 500, 0.2);
  Engine.addSource(state, { id: "m", name: "mono", duration: 0.25 });
  Engine.addSource(state, { id: "s", name: "stereo", duration: 0.25 });
  Engine.appendClip(state, { sourceId: "m", trackId: "track-1", timelineOffsetSec: 0 });
  Engine.appendClip(state, { sourceId: "s", trackId: "track-2", timelineOffsetSec: 0 });
  state.clips.forEach((c) => Object.assign(c, { fadeInSec: 0, fadeOutSec: 0, gainDb: 0 }));
  const sources = { m: { stereo: [mono] }, s: { stereo: [sl, srr] } };
  const run = () => { const r = Mix.createMixRenderer({ state, sources, sampleRate: SR }); r.seek(0); return r.render(n); };

  state.tracks[1].mute = true;                                        // mono clip, centre: -3 dB each side
  let out = run();
  assert.ok(Math.abs(rms(out.left) / rms(mono) - Math.SQRT1_2) < 1e-6);
  assert.ok(maxDiff(out.left, out.right) < 1e-9);
  state.tracks[0].pan = -100;                                         // hard left
  out = run();
  assert.ok(maxDiff(out.left, mono) < 1e-6);
  assert.ok(rms(out.right) < 1e-9);

  state.tracks[0].mute = true;
  state.tracks[1].mute = false;                                       // stereo clip, centre: untouched
  out = run();
  assert.ok(maxDiff(out.left, sl) < 1e-7 && maxDiff(out.right, srr) < 1e-7);
  state.tracks[1].pan = 100;                                          // hard right: left folds into right
  out = run();
  assert.ok(rms(out.left) < 1e-9);
  let worst = 0;
  for (let i = 0; i < n; i += 1) worst = Math.max(worst, Math.abs(out.right[i] - (sl[i] + srr[i])));
  assert.ok(worst < 1e-6);

  state.tracks[1].pan = 0;
  Mixer.setStrip(state, "track-2", { stereoSeparation: -100 });       // mono-ise
  out = run();
  assert.ok(maxDiff(out.left, out.right) < 1e-9);
  Mixer.setStrip(state, "track-2", { stereoSeparation: 0, postPan: -100 });  // balance: right channel off
  out = run();
  assert.ok(maxDiff(out.left, sl) < 1e-7);
  assert.ok(rms(out.right) < 1e-9);
});

test("clip gain, fades and crossfades follow the timeline", () => {
  const n = SR;
  const state = Engine.createInitialState();
  state.masterTrack.fxRack = [];
  state.tracks.forEach((t) => { t.fxRack = []; });
  const dc = new Float32Array(n).fill(0.5);
  Engine.addSource(state, { id: "a", name: "a", duration: 1 });
  Engine.addSource(state, { id: "b", name: "b", duration: 1 });
  Engine.appendClip(state, { sourceId: "a", crossfadePrevSec: 0 });
  Engine.appendClip(state, { sourceId: "b", crossfadePrevSec: 0.2 });
  Object.assign(state.clips[0], { fadeInSec: 0.1, fadeOutSec: 0, gainDb: -6 });
  Object.assign(state.clips[1], { fadeInSec: 0, fadeOutSec: 0.25, gainDb: 0 });
  const sources = { a: { stereo: [dc] }, b: { stereo: [dc] } };
  const r = Mix.createMixRenderer({ state, sources, sampleRate: SR });
  assert.equal(r.totalFrames, Math.round(1.8 * SR));
  r.seek(0);
  const out = r.render(r.totalFrames).left;
  // A single-channel source through the centre pan law: -3 dB
  const k = Math.SQRT1_2 * 0.5;
  const g6 = Math.pow(10, -6 / 20);
  assert.ok(Math.abs(out[0] - k * 0.0001) < 1e-6, "fade-in starts from silence");
  assert.ok(Math.abs(out[2400] - k * (0.0001 + (g6 - 0.0001) * 0.5)) < 1e-5, "half way up the fade-in");
  assert.ok(Math.abs(out[24000] - k * g6) < 1e-6, "clip gain");
  // crossfade 0.8 s .. 1.0 s: first clip fades out while the second fades in (linear, as before)
  const mid = Math.round(0.9 * SR);
  assert.ok(Math.abs(out[mid] - k * (g6 * 0.5 + 0.5)) < 2e-4, `crossfade midpoint ${out[mid]}`);
  assert.ok(Math.abs(out[Math.round(1.2 * SR)] - k) < 1e-6);
  assert.ok(Math.abs(out[out.length - 1]) < 1e-4, "fade-out ends in silence");
});

test("automation moves volume, an effect parameter and a bus fader during the render", () => {
  const p = project(2, tone(2 * SR, 8000, 0.25), new Float32Array(2 * SR));
  Engine.addAutomationPoint(p.state, "track-1", "gain", 0, 100);
  Engine.addAutomationPoint(p.state, "track-1", "gain", 2, 0);
  let out = render(p);
  const lvl = (a, sec) => rms(a, Math.round(sec * SR) - 2400, Math.round(sec * SR) + 2400) / (0.25 * Math.SQRT1_2);
  assert.ok(Math.abs(lvl(out.left, 0.5) - 0.75) < 0.01);
  assert.ok(Math.abs(lvl(out.left, 1.5) - 0.25) < 0.01);

  // An automation clip on an effect parameter: a low-pass closing over an 8 kHz tone.
  p.state.tracks[0].automation.gain = [];
  const filt = slot("filter", { hpfHz: 20, lpfHz: 20000 });
  p.state.tracks[0].fxRack = [filt];
  Mixer.addAutomationClip(p.state, { ownerId: "track-1", slotId: filt.id, param: "lpfHz" }, [{ t: 0, v: 20000 }, { t: 2, v: 2000 }]);
  out = render(p);
  assert.ok(lvl(out.left, 1.9) < lvl(out.left, 0.1) * 0.2, `low-pass closes: ${lvl(out.left, 0.1)} -> ${lvl(out.left, 1.9)}`);

  p.state.tracks[0].fxRack = [];
  p.state.automationClips = [];
  const bus = Mixer.addBus(p.state);
  Mixer.setOutput(p.state, "track-1", bus.id);
  Mixer.addAutomationClip(p.state, { ownerId: bus.id, param: "faderDb" }, [{ t: 0, v: 0 }, { t: 1, v: -20, shape: "hold" }]);
  out = render(p);
  assert.ok(Math.abs(lvl(out.left, 1.5) - 0.1) < 0.005, `bus fader at -20 dB: ${lvl(out.left, 1.5)}`);
});

test("sidechain: a compressor ducks one track when another plays", () => {
  const n = 2 * SR;
  const pad = tone(n, 300, 0.3);
  const voice = new Float32Array(n);
  for (let i = SR; i < n; i += 1) voice[i] = 0.5 * Math.sin((2 * Math.PI * 900 * i) / SR);   // enters at 1 s
  const p = project(2, pad, voice);
  p.state.tracks[0].fxRack = [slot("compressor", { threshold: -40, ratio: 10, attackMs: 5, releaseMs: 80, makeupDb: 0, autoMakeup: 0 }, { sidechainFrom: "track-2" })];
  Mixer.setOutput(p.state, "track-2", "none");                        // the key is not heard
  const out = render(p);
  const before = rms(out.left, 0.5 * SR, 0.9 * SR);
  const during = rms(out.left, 1.5 * SR, 1.9 * SR);
  assert.ok(before > 0.15, `untouched before the key: ${before}`);
  assert.ok(during < before * 0.5, `ducked: ${before} -> ${during}`);
  // Without the sidechain the same compressor would have squashed the pad from the start.
  delete p.state.tracks[0].fxRack[0].sidechainFrom;
  const self = render(p);
  assert.ok(rms(self.left, 0.5 * SR, 0.9 * SR) < before * 0.7);
});

test("freeze: a frozen track plays back like the live one, and tap + prefix reproduce the mix", async () => {
  const p = project(1, noise(SR, 9, 0.2), tone(SR, 500, 0.2));
  p.state.tracks[0].fxRack = [slot("eq", { b3k5: 3 }), slot("limiter"), slot("reverb")];
  p.state.tracks[0].polarity = true;
  const live = render(p);
  const stem = await Mix.renderTrackStem({ state: p.state, sources: p.sources, sampleRate: SR, trackId: "track-1", frames: p.n, yield: false });
  const frozen = render(p, p.n, { frozen: { "track-1": [stem.left, stem.right] } });
  assert.ok(maxDiff(live.left, frozen.left) < 1e-5, `frozen vs live ${maxDiff(live.left, frozen.left)}`);
  assert.equal(frozen.renderer.latency, 0, "a frozen track adds no latency");

  // Render what reaches slot 2 of the track ahead of time, then let the engine start from there.
  const tapR = Mix.createMixRenderer({ state: p.state, sources: p.sources, sampleRate: SR, tap: { stripId: "track-1", slotIndex: 2 }, forceAudible: ["track-1"] });
  tapR.seek(0);
  const pre = tapR.render(p.n);
  const resumed = render(p, p.n, { prefix: { "track-1": { audio: [pre.left, pre.right], slots: 2 } } });
  assert.ok(maxDiff(live.left, resumed.left) < 1e-5, `prefix vs live ${maxDiff(live.left, resumed.left)}`);
});

test("edits made while playing are picked up without restarting the effects", () => {
  const p = project(1, tone(SR, 400, 0.3), new Float32Array(SR));
  p.state.tracks[0].fxRack = [slot("reverb")];
  const r = Mix.createMixRenderer({ state: p.state, sources: p.sources, sampleRate: SR });
  r.seek(0);
  const a = r.render(SR / 2).left;
  p.state.tracks[0].gain = 0;                                         // pull the fader down mid-play
  r.refresh();
  const b = r.render(SR / 2).left;
  assert.ok(rms(a) > 0.05);
  assert.ok(rms(b, 0, 4800) > 1e-4, "the reverb tail is still ringing");
  assert.ok(rms(b, SR / 2 - 2400, SR / 2) < rms(b, 0, 4800), "and dying away");
  const meters = r.readMeters();
  assert.ok(meters.master[0] > 0 && meters["track-1"][0] > 0);
  // loop back to the start without a reset
  p.state.tracks[0].gain = 100;
  r.refresh();
  r.jump(0);
  assert.ok(rms(r.render(SR / 2).left) > 0.05);
});

test("a full two-track mix with a typical chain renders much faster than real time", () => {
  const seconds = 20;
  const p = project(seconds, noise(seconds * SR, 3, 0.2), noise(seconds * SR, 4, 0.2));
  p.state.tracks[0].fxRack = [slot("eq"), slot("compressor"), slot("deesser"), slot("reverb")];
  p.state.tracks[1].fxRack = [slot("eq"), slot("compressor")];
  p.state.masterTrack.fxRack = [slot("eq"), slot("compressor"), slot("limiter")];
  const t0 = process.hrtime.bigint();
  const out = render(p);
  const sec = Number(process.hrtime.bigint() - t0) / 1e9;
  assert.ok(rms(out.left) > 0.01);
  speedFloor(seconds / sec > 3, `only ${(seconds / sec).toFixed(1)}x realtime`);
});
