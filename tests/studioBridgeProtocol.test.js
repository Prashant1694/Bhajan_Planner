// Bridge wire protocol (public/js/live-stream-bridge-protocol.js), including packets produced by the
// Python bridge itself so the two sides can't drift apart.
/* global TextEncoder */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const P = require("../public/js/live-stream-bridge-protocol");
const { bridgePython } = require("./helpers/python");

test("BPAS / BPMC round trip and validation", () => {
  const ch1 = Float32Array.from([0.5, -0.25, 0.125]);
  const ch2 = Float32Array.from([1, 0, -1]);
  const bpas = P.parseBridgePacket(P.packBpas(ch1, ch2));
  assert.equal(bpas.kind, "bpas");
  assert.equal(bpas.valid, true);
  assert.deepEqual([...bpas.ch1], [...ch1]);
  assert.deepEqual([...bpas.ch2], [...ch2]);
  assert.equal(bpas.mono, false);

  const mono = P.parseBridgePacket(P.packBpas(ch1, null));
  assert.equal(mono.valid, true);
  assert.equal(mono.mono, true);
  assert.equal(mono.ch2, mono.ch1, "mono devices: CH2 mirrors CH1 instead of reading past the packet");

  const truncated = P.packBpas(ch1, ch2).slice(0, 12);
  assert.deepEqual(P.parseBridgePacket(truncated).valid, false);

  const pins = [Float32Array.from([0.5, 0.5]), Float32Array.from([-0.25, -0.25]), Float32Array.from([0.125, 0.125])];
  const bpmc = P.parseBridgePacket(P.packBpmc(pins));
  assert.equal(bpmc.numChannels, 3);
  assert.deepEqual(bpmc.channels.map((c) => [...c]), pins.map((c) => [...c]));
  assert.equal(P.parseBridgePacket(P.packBpmc(pins).slice(0, 20)).valid, false);

  assert.equal(P.parseBridgePacket(new ArrayBuffer(4)), null);
  assert.equal(P.parseBridgePacket(new TextEncoder().encode("JUNKJUNKJUNK").buffer), null);
  assert.equal(P.parseBridgePacket("not a buffer"), null);
});

test("text frames and commands", () => {
  assert.deepEqual(P.parseBridgeMessage('{"type":"bridge-info","channels":2}'), { type: "bridge-info", channels: 2 });
  assert.equal(P.parseBridgeMessage("{not json"), null);
  assert.equal(P.parseBridgeMessage('{"no":"type"}'), null);
  assert.equal(P.parseBridgeMessage('["type"]'), null);
  assert.deepEqual(JSON.parse(P.bridgeCommand("set-routing", { ch1: "1", ch2: "0" })), { ch1: "1", ch2: "0", type: "set-routing" });
  assert.throws(() => P.bridgeCommand("set-routng"), /Unknown bridge command/);
});

test("packets packed by the Python bridge parse identically in JS", (t) => {
  const py = bridgePython();
  if (!py) {
    t.skip("needs Windows and Python 3 (the bridge is Windows software)");
    return;
  }
  const bridge = path.join(__dirname, "../scripts/local_asio_bridge.py").replace(/\\/g, "/");
  const script = [
    "import importlib.util, base64, json",
    `spec = importlib.util.spec_from_file_location("b", "${bridge}")`,
    "b = importlib.util.module_from_spec(spec); spec.loader.exec_module(b)",
    "bpas = b.pack_bpas_packet([0.5, -0.25, 0.125], [1.0, 0.0, -1.0])",
    "bpmc = b.pack_bpmc_packet([[0.5, 0.5], [-0.25, -0.25], [0.125, 0.125]], 2)",
    "print(json.dumps({'bpas': base64.b64encode(bpas).decode(), 'bpmc': base64.b64encode(bpmc).decode()}))"
  ].join("\n");
  const r = spawnSync(py, ["-B", "-c", script], { encoding: "utf8", stdio: "pipe", timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  const toBuf = (b64) => {
    const b = Buffer.from(b64, "base64");
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  const bpas = P.parseBridgePacket(toBuf(out.bpas));
  assert.equal(bpas.valid, true);
  assert.deepEqual([...bpas.ch1], [0.5, -0.25, 0.125]);
  assert.deepEqual([...bpas.ch2], [1, 0, -1]);
  const bpmc = P.parseBridgePacket(toBuf(out.bpmc));
  assert.equal(bpmc.valid, true);
  assert.deepEqual(bpmc.channels.map((c) => [...c]), [[0.5, 0.5], [-0.25, -0.25], [0.125, 0.125]]);
});

test("protocol version handshake: studio and bridge agree; older / newer bridges are reported", () => {
  const fs = require("node:fs");
  const py = fs.readFileSync(path.join(__dirname, "../scripts/bp_bridge/protocol.py"), "utf8");
  const pyVersion = Number((py.match(/^PROTOCOL_VERSION = (\d+)/m) || [])[1]);
  assert.equal(P.BRIDGE_PROTOCOL_VERSION, pyVersion, "JS and Python protocol versions must match");

  assert.equal(P.checkBridgeVersion({ type: "bridge-info", protocol: "BPAS-v1" }).level, "outdated");
  assert.equal(P.checkBridgeVersion({ protocolVersion: pyVersion }).ok, true);
  const newer = P.checkBridgeVersion({ protocolVersion: pyVersion + 1, bridgeVersion: "2099.1.1" });
  assert.equal(newer.level, "newer");
  assert.match(newer.message, /Reload/);
  assert.match(P.checkBridgeVersion({}).message, /update it/);
});

test("message router dispatches text by type and valid packets by kind; ignores malformed frames", () => {
  const seen = [];
  const route = P.createBridgeMessageRouter({
    "bridge-info": (m) => seen.push(["info", m.channels]),
    "input-levels": (m) => seen.push(["levels", m.peaksDb.length]),
    text: (m) => seen.push(["other", m.type]),
    bpmc: (pkt) => seen.push(["bpmc", pkt.numChannels])
  });
  assert.equal(route('{"type":"bridge-info","channels":2}'), "bridge-info");
  assert.equal(route('{"type":"input-levels","peaksDb":[-12,-30]}'), "input-levels");
  assert.equal(route('{"type":"pong","xruns":0}'), "pong");
  assert.equal(route("not json"), null);
  assert.equal(route(P.packBpmc([Float32Array.of(0.1, 0.2)])), "bpmc");
  assert.equal(route(P.packBpmc([Float32Array.of(0.1, 0.2)]).slice(0, 10)), "bpmc", "truncated: recognised, not dispatched");
  assert.equal(route(P.packBpas(Float32Array.of(1), Float32Array.of(1))), "bpas", "no bpas handler: ignored");
  assert.deepEqual(seen, [["info", 2], ["levels", 2], ["other", "pong"], ["bpmc", 1]]);
  assert.equal(P.bridgeUrl("monitor"), "ws://127.0.0.1:17940/?mode=monitor");
  assert.equal(P.bridgeUrl(), "ws://127.0.0.1:17940");
});
