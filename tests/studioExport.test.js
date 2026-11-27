// DAW export encoding (public/js/live-stream-export.js) with a fake LAME worker.
/* global queueMicrotask */
const test = require("node:test");
const assert = require("node:assert/strict");
const X = require("../public/js/live-stream-export");

function makeWorker({ failOnEncode = false } = {}) {
  const made = [];
  class FakeWorker {
    constructor(url) { this.url = url; this.posted = []; made.push(this); }
    postMessage(m) {
      this.posted.push(m);
      queueMicrotask(() => {
        if (m.type === "encode") {
          if (failOnEncode) return this.onerror({ message: "lame crashed" });
          this.onmessage({ data: { type: "chunk", buffer: new Uint8Array(m.left.length).fill(1).buffer } });
        } else if (m.type === "flush") {
          this.onmessage({ data: { type: "chunk", buffer: new Uint8Array([9]).buffer } });
          this.onmessage({ data: { type: "flushed" } });
        }
      });
    }
    terminate() { this.terminated = true; }
  }
  return { FakeWorker, made };
}

test("MP3 export: blocks in order, progress, flush tail, worker always terminated", async () => {
  const { FakeWorker, made } = makeWorker();
  const n = X.MP3_BLOCK_FRAMES * 2 + 100;
  const left = new Float32Array(n).fill(0.5);
  const right = new Float32Array(n).fill(-0.5);
  const progress = [];
  const chunks = await X.encodeMp3(left, right, {
    sampleRate: 44100,
    kbps: 256,
    WorkerImpl: FakeWorker,
    yieldFn: async () => { },
    onProgress: (f) => progress.push(f)
  });
  const w = made[0];
  assert.deepEqual(w.posted[0], { type: "init", channels: 2, sampleRate: 44100, kbps: 256 });
  const encodes = w.posted.filter((m) => m.type === "encode");
  assert.deepEqual(encodes.map((m) => m.left.length), [X.MP3_BLOCK_FRAMES, X.MP3_BLOCK_FRAMES, 100]);
  assert.equal(encodes[0].left[0], 16383, "0.5 * 32767 truncated");
  assert.equal(encodes[0].right[0], -16384);
  assert.equal(w.posted.at(-1).type, "flush");
  assert.deepEqual(chunks.map((c) => c.length), [X.MP3_BLOCK_FRAMES, X.MP3_BLOCK_FRAMES, 100, 1]);
  assert.equal(progress.at(-1), 1);
  assert.ok(progress.every((p, i) => i === 0 || p >= progress[i - 1]));
  assert.equal(w.terminated, true);
});

test("a dithering converter is used when supplied; encoder failure rejects and still terminates", async () => {
  const { FakeWorker, made } = makeWorker();
  let calls = 0;
  await X.encodeMp3(new Float32Array(10), null, {
    WorkerImpl: FakeWorker,
    yieldFn: async () => { },
    toInt16: (x) => { calls += 1; return new Int16Array(x.length); }
  });
  assert.equal(calls, 2, "left + right (mono input is duplicated)");
  assert.equal(made[0].terminated, true);

  const failing = makeWorker({ failOnEncode: true });
  await assert.rejects(
    X.encodeMp3(new Float32Array(10), new Float32Array(10), { WorkerImpl: failing.FakeWorker, yieldFn: async () => { } }),
    /lame crashed/
  );
  assert.equal(failing.made[0].terminated, true);
  assert.equal(X.exportFileName({ sessionDate: "2026-11-27", format: "mp3", kbps: 320 }), "2026-11-27_Edited_320k.mp3");
  assert.equal(X.exportFileName({ sessionDate: "2026-11-27", format: "wav", bitDepth: 24 }), "2026-11-27_Master_24bit.wav");
});
