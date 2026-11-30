// Audit P7.6: the capture worklets send audio to the page only while it is used (the mix while on air, the dry
// inputs while recording); otherwise about 40 messages a second, each with new buffers made on the audio thread,
// were thrown away. Meter telemetry and the dry frame clock go on either way, and capture starts on.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");

function loadWorklets() {
  const regMap = {};
  const ctx = {
    sampleRate: 48000,
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { onmessage: null, sent: [], postMessage(d) { this.sent.push(d); } };
      }
    },
    registerProcessor(name, cls) { regMap[name] = cls; },
    Float32Array,
    Int16Array,
    Math,
    Number,
    Object
  };
  const dsp = fs.readFileSync(path.join(ROOT, "public/js/live-stream-dsp.js"), "utf8");
  const worklet = fs.readFileSync(path.join(ROOT, "public/js/live-stream-worklet.js"), "utf8");
  vm.runInNewContext(`${dsp}\n${worklet}`, ctx);
  return regMap;
}

function feed(proc, seconds, amp = 0.3) {
  const n = Math.round(48000 * seconds);
  const l = new Float32Array(128);
  const r = new Float32Array(128);
  for (let off = 0; off + 128 <= n; off += 128) {
    for (let i = 0; i < 128; i++) {
      l[i] = Math.sin((2 * Math.PI * 1000 * (off + i)) / 48000) * amp;
      r[i] = l[i] * 0.5;
    }
    proc.process([[l, r]]);
  }
}

const count = (proc, type) => proc.port.sent.filter((m) => m.type === type).length;

test("P7.6: the mix capture sends PCM only while on, and its meter telemetry always", () => {
  const W = loadWorklets();
  const cap = new W["bp-pcm-capture"]();
  feed(cap, 1);
  const pcmOn = count(cap, "pcm");
  const teleOn = count(cap, "master-telemetry");
  assert.ok(pcmOn >= 20, `capture starts on (${pcmOn} blocks in 1 s)`);
  cap.port.onmessage({ data: { type: "capture", on: false } });
  cap.port.sent.length = 0;
  feed(cap, 1);
  assert.equal(count(cap, "pcm"), 0, "no PCM while off");
  assert.ok(Math.abs(count(cap, "master-telemetry") - teleOn) <= 1, "the meters' telemetry goes on at the same rate");
  cap.port.onmessage({ data: { type: "capture", on: true } });
  cap.port.sent.length = 0;
  feed(cap, 1);
  const blocks = cap.port.sent.filter((m) => m.type === "pcm");
  assert.ok(blocks.length >= 20, "PCM again once on");
  assert.equal(blocks[0].left.length, 2304, "whole blocks");
  assert.ok(blocks[0].left.some((v) => v !== 0), "with the audio in them");
});

test("P7.6: the dry capture sends its blocks only while on; its clock and telemetry go on", () => {
  const W = loadWorklets();
  const dry = new W["bp-dry-capture"]();
  dry.port.onmessage({ data: { type: "capture", on: false } });
  feed(dry, 1);
  assert.equal(count(dry, "dry-pcm"), 0, "no blocks while off");
  assert.ok(count(dry, "input-telemetry") >= 4, "the soundcheck's telemetry goes on");
  // Recording starts: capture on, then the clock reset (as the studio sends them).
  dry.port.onmessage({ data: { type: "capture", on: true } });
  dry.port.onmessage({ data: { type: "reset-clock" } });
  dry.port.sent.length = 0;
  feed(dry, 1);
  const blocks = dry.port.sent.filter((m) => m.type === "dry-pcm");
  assert.ok(blocks.length >= 23, `blocks while on (${blocks.length})`);
  assert.equal(blocks[0].startFrame, 0, "the first block starts the take's clock");
  for (let i = 1; i < blocks.length; i++) assert.equal(blocks[i].startFrame, blocks[i - 1].totalFrames, "no frame lost between blocks");
  // A flush while off sends nothing stale.
  dry.port.onmessage({ data: { type: "capture", on: false } });
  dry.port.sent.length = 0;
  feed(dry, 0.01);
  dry.port.onmessage({ data: { type: "flush" } });
  assert.equal(count(dry, "dry-pcm"), 0);
});
