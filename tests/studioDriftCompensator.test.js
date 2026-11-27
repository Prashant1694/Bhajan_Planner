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
