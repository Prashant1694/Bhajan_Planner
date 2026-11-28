// Live console graph wiring (public/js/live-stream-graph.js), verified with a mock AudioContext that
// records every connection: channel order, structural fallback, raw recording tap, broadcast tap,
// settings application through the shared mapping, monitor solo, bridge routing and teardown.
const test = require("node:test");
const assert = require("node:assert/strict");
const Graph = require("../public/js/live-stream-graph");
const Dsp = require("../public/js/live-stream-dsp");
const Schema = require("../public/js/live-stream-schema");

function makeMockAudio({ failWorklets = [] } = {}) {
  const edges = [];
  let seq = 0;
  const param = (v = 0) => ({ value: v, setTargetAtTime(x) { this.value = x; } });
  const node = (kind, extra = {}) => {
    const n = Object.assign({
      kind,
      id: ++seq,
      channelCount: 2,
      connect(dest, out = 0, inp = 0) {
        edges.push({ from: n, to: dest, out, inp });
        return dest;
      },
      disconnect() {
        n.disconnected = true;
      }
    }, extra);
    return n;
  };
  const ctx = {
    sampleRate: 48000,
    currentTime: 0,
    destination: node("destination"),
    createGain: () => node("gain", { gain: param(1) }),
    createBiquadFilter: () => node("biquad", { type: "lowpass", frequency: param(350), Q: param(1), gain: param(0) }),
    createDynamicsCompressor: () => node("compressor", {
      threshold: param(-24), ratio: param(12), knee: param(30), attack: param(0.003), release: param(0.25), reduction: 0
    }),
    createAnalyser: () => node("analyser", { fftSize: 2048, smoothingTimeConstant: 0.8 }),
    createConvolver: () => node("convolver", { buffer: null }),
    createChannelSplitter: (n) => node("splitter", { numberOfOutputs: n }),
    createChannelMerger: (n) => node("merger", { numberOfInputs: n }),
    createStereoPanner: () => node("panner", { pan: param(0) }),
    createMediaStreamDestination: () => node("msdest", { stream: {} }),
    createScriptProcessor: () => node("script", { onaudioprocess: null }),
    createBuffer: (ch, len, sr) => ({ numberOfChannels: ch, length: len, sampleRate: sr, getChannelData: () => new Float32Array(len) })
  };
  function AWN(c, name, opts) {
    if (failWorklets.includes(name)) throw new Error(`no ${name}`);
    const n = node(`worklet:${name}`, { processorName: name, opts });
    n.port = { sent: [], onmessage: null, postMessage(m) { this.sent.push(m); } };
    return n;
  }
  const source = node("source", { channelCount: 2 });
  return { ctx, edges, AWN, source };
}

const outs = (edges, n) => edges.filter((e) => e.from === n).map((e) => e.to);
const ins = (edges, n) => edges.filter((e) => e.to === n);

function assertChain(edges, chain, label) {
  for (let i = 0; i < chain.length - 1; i++) {
    assert.ok(chain[i] && chain[i + 1], `${label}: missing node at ${i}`);
    assert.ok(outs(edges, chain[i]).includes(chain[i + 1]), `${label}: ${chain[i].kind}#${i} -> ${chain[i + 1].kind}`);
  }
}

function build(opts = {}) {
  const m = makeMockAudio(opts);
  const meters = [];
  const built = Graph.buildLiveGraph(m.ctx, {
    source: m.source,
    mode: "device",
    hwChannels: 2,
    impulse: { fake: true },
    AudioWorkletNodeImpl: m.AWN,
    onDspMeters: (role, data) => meters.push([role, data])
  });
  return Object.assign(m, built, { meters });
}

test("both channels run Trim -> filters -> EQ -> shared dynamics -> fader -> mute -> pan", () => {
  const { edges, nodes: n } = build();
  assertChain(edges, [n.vocalTrimGain, n.vocalHpf, n.vocalHpf2, n.vocalLpf, n.vocalEqLow, n.vocalEqMid, n.vocalEqHigh,
    n.vocalProDspNode, n.vocalGain, n.vocalMuteGain, n.vocalPanner], "vocal");
  assertChain(edges, [n.instTrimGain, n.instHpf, n.instHpf2, n.instLpf, n.instEqLow, n.instEqMid, n.instEqHigh,
    n.instProDspNode, n.instGain, n.instMuteGain, n.instPanner], "inst");
  assert.equal(n.vocalProDspNode.processorName, "bp-pro-dsp");
  // Structural bypass: the native de-esser / compressors are not in the signal path at all.
  for (const k of ["vocalDeesser", "vocalComp", "instComp", "glueComp", "limiter"]) {
    assert.equal(ins(edges, n[k]).length, 0, `${k} must not be connected when the worklet runs`);
  }
  // Master: EQ -> live loudness target -> glue comp + true-peak limiter -> master gain
  assertChain(edges, [n.m80, n.m250, n.m1k, n.m3k5, n.m10k, n.masterLevelerNode, n.masterProDspNode, n.masterOutGain], "master");
  assert.equal(n.masterLevelerNode.processorName, "bp-loudness-leveler");
});

test("the live loudness target follows the console settings and is skipped when it cannot load", () => {
  const { nodes: n, ctx } = build();
  const config = Schema.normalizeStudioConfig({});
  assert.equal(config.master.loudnessLeveler, true);
  assert.equal(config.master.loudnessTargetLufs, -16);
  Graph.applyConfigToGraph(ctx, n, config, {});
  assert.deepEqual(n.masterLevelerNode.port.sent.pop().params, { enabled: 1, targetLufs: -16 });
  config.master.loudnessLeveler = false;
  config.master.loudnessTargetLufs = -99;
  const off = Schema.normalizeStudioConfig(config);
  assert.equal(off.master.loudnessTargetLufs, -24, "target is clamped to a sane range");
  Graph.applyConfigToGraph(ctx, n, off, {});
  assert.deepEqual(n.masterLevelerNode.port.sent.pop().params, { enabled: 0, targetLufs: -24 });

  const without = build({ failWorklets: ["bp-loudness-leveler"] });
  assert.equal(without.nodes.masterLevelerNode, null);
  assertChain(without.edges, [without.nodes.m10k, without.nodes.masterProDspNode, without.nodes.masterOutGain], "master without leveler");
});

test("without AudioWorklet dynamics the native fallback chain is used (never both)", () => {
  const { edges, nodes: n } = build({ failWorklets: ["bp-pro-dsp", "bp-loudness-leveler"] });
  assert.equal(n.vocalProDspNode, null);
  assertChain(edges, [n.vocalEqHigh, n.vocalDeesser, n.vocalComp, n.vocalGain], "vocal fallback");
  assertChain(edges, [n.instEqHigh, n.instComp, n.instGain], "inst fallback");
  assertChain(edges, [n.m10k, n.glueComp, n.limiter, n.masterOutGain], "master fallback");
});

test("raw recording taps the input pins before Trim; broadcast taps the processed master", () => {
  const { edges, nodes: n, ctx } = build();
  assert.equal(n.ch1PinGains.length, 2);
  n.ch1PinGains.forEach((g) => {
    assert.ok(edges.some((e) => e.from === g && e.to === n.dryPreMerger && e.inp === 0), "CH1 pin -> raw input 0");
    assert.ok(outs(edges, g).includes(n.vocalTrimGain));
  });
  n.ch2PinGains.forEach((g) => {
    assert.ok(edges.some((e) => e.from === g && e.to === n.dryPreMerger && e.inp === 1), "CH2 pin -> raw input 1");
    assert.ok(outs(edges, g).includes(n.instTrimGain));
  });
  const rawSources = new Set(ins(edges, n.dryPreMerger).map((e) => e.from));
  assert.ok([...rawSources].every((src) => n.ch1PinGains.includes(src) || n.ch2PinGains.includes(src)),
    "nothing processed (trim/EQ/dynamics) reaches the raw recording");
  assertChain(edges, [n.dryPreMerger, n.dryWorkletNode], "raw capture");
  assertChain(edges, [n.masterOutGain, n.broadcastMuteGain, n.masterAnalyser, n.workletNode, n.silentSink, ctx.destination], "broadcast tap");
  assert.equal(n.workletNode.processorName, "bp-pcm-capture");
});

test("dynamics meters from the strip processors reach the caller by role", () => {
  const { nodes: n, meters } = build();
  n.vocalProDspNode.port.onmessage({ data: { type: "dsp-meters", compGrDb: -3 } });
  n.masterProDspNode.port.onmessage({ data: { type: "dsp-meters", limiterGrDb: -1 } });
  assert.deepEqual(meters.map((m) => m[0]), ["vocal", "master"]);
});

test("settings apply through the shared mapping: routing, trim/polarity, EQ, dynamics, master", () => {
  const { ctx, nodes: n } = build();
  const config = Schema.normalizeStudioConfig({
    ch1InputSource: "1",
    ch2InputSource: "0",
    vocal: { trimDb: 6, polarity: true, mid: 3, midFreq: 2800, compRatio: 4 },
    master: { b3k5: 2, glueComp: true, limiter: true }
  });
  const res = Graph.applyConfigToGraph(ctx, n, config, {});
  assert.equal(res.bridgeRoutingSig, "");
  assert.deepEqual(n.ch1PinGains.map((g) => g.gain.value), [0, 1], "CH1 <- input 2");
  assert.deepEqual(n.ch2PinGains.map((g) => g.gain.value), [1, 0], "CH2 <- input 1");
  assert.ok(Math.abs(n.vocalTrimGain.gain.value + Math.pow(10, 6 / 20)) < 1e-9, "trim +6 dB with polarity flip");

  const vocalStrip = Dsp.mapLiveChannelToStrip("vocal", config.vocal);
  assert.equal(n.vocalEqMid.frequency.value, vocalStrip.eq.b2Freq);
  assert.equal(n.vocalEqMid.gain.value, vocalStrip.eq.b2Gain);
  assert.deepEqual(n.vocalProDspNode.port.sent.at(-1), { type: "params", params: vocalStrip.dynamics });
  assert.deepEqual(n.instProDspNode.port.sent.at(-1).params, Dsp.mapLiveChannelToStrip("inst", config.inst).dynamics);
  const masterStrip = Dsp.mapLiveMasterToStrip(config.master);
  assert.equal(n.m3k5.gain.value, masterStrip.eq.b4Gain);
  assert.deepEqual(n.masterProDspNode.port.sent.at(-1).params, masterStrip.dynamics);

  Graph.applyConfigToGraph(ctx, n, Schema.normalizeStudioConfig({ ch1InputSource: "stereo:0:1" }), {});
  assert.deepEqual(n.ch1PinGains.map((g) => g.gain.value), [0.5, 0.5], "stereo pair summed at -6 dB each");
});

test("monitor solo / broadcast mute and bridge routing commands (sent once per change)", () => {
  const { ctx, nodes: n } = build();
  const config = Schema.normalizeStudioConfig({ ch1InputSource: "0", ch2InputSource: "1" });
  Graph.applyConfigToGraph(ctx, n, config, { monitorEnabled: true, soloChannel: "vocal", monitorVolume: 0.5, broadcastMuted: true });
  assert.deepEqual([n.monMasterGain.gain.value, n.monInstPflGain.gain.value, n.monVocalPflGain.gain.value], [0, 0, 0.5]);
  assert.equal(n.broadcastMuteGain.gain.value, 0);
  Graph.applyConfigToGraph(ctx, n, config, { monitorEnabled: false });
  assert.deepEqual([n.monMasterGain.gain.value, n.monVocalPflGain.gain.value], [0, 0]);

  const sent = [];
  const env = { bridgeRoutingActive: true, sendBridgeCommand: (m) => sent.push(m) };
  const r1 = Graph.applyConfigToGraph(ctx, n, config, env);
  const r2 = Graph.applyConfigToGraph(ctx, n, config, Object.assign({}, env, { lastBridgeRoutingSig: r1.bridgeRoutingSig }));
  assert.deepEqual(sent, [{ type: "set-routing", ch1: "0", ch2: "1" }]);
  assert.equal(r2.bridgeRoutingSig, "0|1");
});

test("teardown detaches every worklet and processing node", () => {
  const { nodes: n } = build();
  Graph.disposeLiveGraph(n);
  for (const k of ["dryWorkletNode", "vocalProDspNode", "instProDspNode", "masterProDspNode", "workletNode"]) {
    assert.equal(n[k].disconnected, true, `${k} disconnected`);
    assert.equal(n[k].port.onmessage, null, `${k} handler removed`);
  }
});
