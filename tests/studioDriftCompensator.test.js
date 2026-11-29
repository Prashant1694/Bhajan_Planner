// Bridge ingest: jitter buffer + clock-drift compensation (LiveStreamDsp.createDriftCompensator) and the
// bp-asio-ingest worklet that uses it. Before this, a delivery stall inserted silence and interface /
// AudioContext clock drift slowly over- or under-ran the buffer, both audible in the raw stems.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Dsp = require("../public/js/live-stream-dsp");
const H = require("./helpers/workletHarness");

const FS = 48000;

test("windowed-sinc interpolation: exact at whole samples, error below -100 dB up to 20 kHz", () => {
  const c = Dsp.createDriftCompensator({ channels: 1, capacity: 8192 });
  const noise = Float32Array.from({ length: 4000 }, (_, i) => Math.sin(i * 12.9898) * 0.9);
  c.push([noise], noise.length);
  for (let i = 100; i < 3900; i++) assert.ok(Math.abs(c.sampleAt(0, i) - noise[i]) < 1e-12);

  for (const f of [100, 1000, 5000, 10000, 16000, 20000]) {
    const s = Dsp.createDriftCompensator({ channels: 1, capacity: 8192 });
    const sig = Float32Array.from({ length: 6000 }, (_, i) => Math.sin((2 * Math.PI * f * i) / FS));
    s.push([sig], sig.length);
    let err = 0;
    let pow = 0;
    for (let k = 0; k < 500; k++) {
      const pos = 1000 + k * 3.37;
      const ideal = Math.sin((2 * Math.PI * f * pos) / FS);
      err += (s.sampleAt(0, pos) - ideal) ** 2;
      pow += ideal ** 2;
    }
    const db = 10 * Math.log10(err / pow);
    assert.ok(db < -100, `${f} Hz interpolation error ${db.toFixed(1)} dB`);
  }
});

// Producer on the interface clock (with drift), delivering in bursts; consumer = 128-frame render quanta.
function simulate({ driftPpm, seconds, burst, stallAt = null, stallSeconds = 0 }) {
  const c = Dsp.createDriftCompensator({ channels: 2 });
  const out = [new Float32Array(128), new Float32Array(128)];
  const rate = FS * (1 + driftPpm / 1e6);
  let t = 0;
  let produced = 0;
  let phase = 0;
  let maxJump = 0;
  let last = null;
  let silentBlocks = 0;
  for (let b = 0; b < (seconds * FS) / 128; b++) {
    t += 128 / FS;
    const stalled = stallAt !== null && t >= stallAt && t < stallAt + stallSeconds;
    const want = Math.floor(t * rate) - produced;
    if (!stalled && want >= burst) {
      const a = new Float32Array(want);
      for (let i = 0; i < want; i++) {
        a[i] = 0.8 * Math.sin(phase);
        phase += (2 * Math.PI * 1000) / FS;
      }
      c.push([a, a], want);
      produced += want;
    }
    if (c.pull(out, 128)) {
      for (let i = 0; i < 128; i++) {
        if (last !== null) maxJump = Math.max(maxJump, Math.abs(out[0][i] - last));
        last = out[0][i];
      }
    } else {
      silentBlocks += 1;
    }
  }
  return { stats: c.stats(), maxJump, silentBlocks };
}

test("locks to the interface clock drift with bursty delivery: no gaps, no drops, click-free", () => {
  const sineStep = 0.8 * ((2 * Math.PI * 1000) / FS); // largest sample-to-sample change of the test tone
  for (const [drift, burst] of [[100, 512], [-150, 512], [300, 2048], [-300, 2048]]) {
    const { stats, maxJump, silentBlocks } = simulate({ driftPpm: drift, seconds: 120, burst });
    assert.equal(stats.underruns, 0, `${drift} ppm: underruns`);
    assert.equal(stats.overflows, 0, `${drift} ppm: overflows`);
    assert.ok(Math.abs(stats.driftPpm - drift) < 60, `${drift} ppm: locked at ${stats.driftPpm.toFixed(1)} ppm`);
    assert.ok(maxJump <= sineStep * 1.01, `${drift} ppm: output discontinuity ${maxJump}`);
    assert.ok(silentBlocks <= Math.ceil((3072 + 2048) / 128) + 2, "only the initial fill is silent");
  }
});

// Realistic delivery: 480-frame packets on the interface clock, random latency, 15.6 ms message-loop
// quantisation and short main-thread stalls. The end-to-end bridge test measured the old loop swinging the
// ratio by up to 1500 ppm within a second (audible flutter on held notes); the pitch must stay steady.
function jitteredRun(driftPpm, seed, seconds = 200, opts = {}) {
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const c = Dsp.createDriftCompensator(Object.assign({ channels: 1 }, opts.compensator || {}));
  const out = [new Float32Array(128)];
  const pkt = new Float32Array(480);
  const packetSec = 480 / (FS * (1 + driftPpm / 1e6));
  const busyStartSec = opts.busyStartSec || 0;
  const arrivals = [];
  let tDev = 0;
  let stallUntil = 0;
  while (tDev < seconds + 1) {
    tDev += packetSec;
    if (rnd() < 0.1 * packetSec) stallUntil = tDev + 0.02 + rnd() * 0.02; // ~6 stalls/min, 20-40 ms
    if (tDev < busyStartSec && rnd() < 0.02) stallUntil = tDev + 0.05 + rnd() * 0.05; // page busy at start-up
    const t = Math.max(tDev + 0.002 - Math.log(1 - rnd()) * 0.003, stallUntil);
    arrivals.push(Math.max(Math.ceil(t / 0.0156) * 0.0156, arrivals.length ? arrivals[arrivals.length - 1] : 0));
  }
  let ai = 0;
  const ratios = [];
  let startExcursion = 0;
  for (let b = 0; b < (seconds * FS) / 128; b++) {
    const t = ((b + 1) * 128) / FS;
    while (ai < arrivals.length && arrivals[ai] <= t) {
      c.push([pkt], 480);
      ai++;
    }
    c.pull(out, 128);
    if (t > 5 && t < 90) startExcursion = Math.max(startExcursion, Math.abs(c.stats().driftPpm - driftPpm));
    if (t > 120) ratios.push(c.stats().driftPpm);
  }
  const perSec = Math.floor(FS / 128);
  let worstSwing = 0;
  for (let i = 0; i + perSec <= ratios.length; i += perSec) {
    const w = ratios.slice(i, i + perSec);
    worstSwing = Math.max(worstSwing, Math.max(...w) - Math.min(...w));
  }
  const mean = ratios.reduce((a, v) => a + v, 0) / ratios.length;
  return { stats: c.stats(), worstSwing, lockErr: mean - driftPpm, startExcursion };
}

test("steady pitch under realistic delivery jitter: no flutter, locked, no dropouts", () => {
  for (const [drift, seed] of [[62.5, 1], [300, 2], [-300, 3]]) {
    const { stats, worstSwing, lockErr } = jitteredRun(drift, seed);
    assert.equal(stats.underruns, 0, `${drift} ppm: underruns`);
    assert.ok(worstSwing < 40, `${drift} ppm: ratio swings ${worstSwing.toFixed(1)} ppm within 1 s (flutter)`);
    assert.ok(Math.abs(lockErr) < 30, `${drift} ppm: locked ${lockErr.toFixed(1)} ppm off`);
  }
});

// Seen on the real interface: stalls while the page starts up pulled the old tracker ~690 ppm off for a
// minute. Readings far from the prediction are clamped and the offset prior is that of real interfaces.
test("a busy start-up (delivery stalls in the first 20 s) does not throw the pitch far off", () => {
  for (const [drift, seed] of [[5, 11], [62.5, 12], [-150, 13]]) {
    const { startExcursion } = jitteredRun(drift, seed, 100, { busyStartSec: 20 });
    assert.ok(startExcursion < 300, `${drift} ppm: start-up excursion ${startExcursion.toFixed(0)} ppm`);
  }
  const old = jitteredRun(62.5, 12, 100, { busyStartSec: 20, compensator: { innovationClamp: 0, measNoiseFrames: 150, initialOffsetPpm: 300 } });
  assert.ok(old.startExcursion > 300, "the previous settings are what this guards against");
});

test("a delivery stall longer than the buffer re-primes with a deeper buffer instead of clicking forever", () => {
  const { stats } = simulate({ driftPpm: 0, seconds: 30, burst: 512, stallAt: 10, stallSeconds: 0.3 });
  assert.equal(stats.underruns, 1, "the stall is counted once");
  assert.equal(stats.targetFrames, Math.round(3072 * 1.5), "buffer deepened by 50 %");
  assert.equal(stats.primed, true, "playing again after the stall");
});

test("overflow guard: a reader that falls far behind is moved back to the target fill", () => {
  const c = Dsp.createDriftCompensator({ channels: 1, capacity: 8192, targetFrames: 1024 });
  const block = new Float32Array(4096);
  c.push([block], 4096);
  c.push([block], 4096);
  const st = c.stats();
  assert.equal(st.overflows, 1);
  assert.equal(Math.round(st.bufferedFrames), 1024);
});

test("bp-asio-ingest worklet: primes, plays, reports health; mono devices leave CH2 silent", () => {
  const files = [path.join(__dirname, "../public/js/live-stream-dsp.js"), path.join(__dirname, "../public/js/live-stream-worklet.js")];
  const { registered } = H.loadWorkletScope(files, FS);
  const node = new registered["bp-asio-ingest"]();
  const send = (ch1, ch2, channels) => node.port.onmessage({ data: { type: "asio-pcm", ch1, ch2, channels } });
  const run = () => {
    const outputs = [[new Float32Array(128), new Float32Array(128)]];
    node.process([], outputs);
    return outputs[0];
  };

  const ones = new Float32Array(512).fill(0.5);
  send(ones, ones, 2);
  assert.ok(run()[0].every((v) => v === 0), "silent until the jitter buffer reaches its target");
  for (let i = 0; i < 8; i++) send(ones, ones, 2);
  const [l, r] = run();
  assert.ok(Math.abs(l[64] - 0.5) < 1e-6 && Math.abs(r[64] - 0.5) < 1e-6, "audio flows once primed");

  node.port.onmessage({ data: { type: "reset" } });
  for (let i = 0; i < 10; i++) send(ones, null, 1);
  const [ml, mr] = run();
  assert.ok(Math.abs(ml[64] - 0.5) < 1e-6);
  assert.ok(mr.every((v) => v === 0), "mono device: CH2 is silence, never a copy of CH1");

  for (let i = 0; i < 80; i++) {
    if (i % 4 === 0) send(new Float32Array(512).fill(0.5), null, 1);
    run();
  }
  const tele = node.port.sent.filter((m) => m.type === "asio-telemetry").at(-1);
  assert.ok(tele, "telemetry posted");
  for (const k of ["bufferedFrames", "targetFrames", "driftPpm", "underruns", "overflows", "primed"]) {
    assert.ok(k in tele, `telemetry has ${k}`);
  }
});
