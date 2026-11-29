/**
 * Wire protocol of the local audio bridge (scripts/local_asio_bridge.py, ws://127.0.0.1:17940).
 * Binary packets (little-endian):
 *   BPAS  "BPAS" u32 frames | f32[frames] CH1 | f32[frames] CH2 (CH2 optional: mono devices)
 *   BPMC  "BPMC" u16 channels u16 frames | f32[frames] per physical pin (planar)
 * Text frames are JSON objects with a "type" (bridge-info, input-levels, asio-panel-status, pong ...).
 * Parsers validate lengths, so a truncated packet is reported instead of throwing inside a socket
 * handler. Python <-> JS layout is checked in tests/studioBridgeProtocol.test.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStudioBridgeProtocol = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const HEADER_BYTES = 8;
  // Protocol this studio page speaks (scripts/bp_bridge/protocol.py PROTOCOL_VERSION). Bridges from before
  // versioning send only "protocol": "BPAS-v1" and count as version 1.
  const BRIDGE_PROTOCOL_VERSION = 3;
  const BRIDGE_URL = "ws://127.0.0.1:17940";

  // mode "monitor": levels + device info only (no audio); "storage": the recordings folder and stem
  // recording (live-stream-bridge-storage.js); default: capture client (audio packets).
  function bridgeUrl(mode) {
    if (mode === "monitor" || mode === "storage") return `${BRIDGE_URL}/?mode=${mode}`;
    return BRIDGE_URL;
  }
  const COMMANDS = Object.freeze([
    "ping",
    "set-client-mode",
    "set-multichannel-tap",
    "set-routing",
    "select-device",
    "refresh-devices",
    "open-asio-panel"
  ]);

  function magicOf(view) {
    return String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  }

  // Returns null for anything that is not a bridge packet, otherwise
  // { kind: "bpas" | "bpmc", valid, ... }. Float32 views share the packet buffer (copy before transfer).
  function parseBridgePacket(buf) {
    if (!(buf instanceof ArrayBuffer) || buf.byteLength < HEADER_BYTES) return null;
    const view = new DataView(buf);
    const magic = magicOf(view);
    if (magic === "BPAS") {
      const frames = view.getUint32(4, true);
      const bytesPerCh = frames * 4;
      if (frames === 0) return { kind: "bpas", valid: false, reason: "empty packet" };
      if (buf.byteLength < HEADER_BYTES + bytesPerCh) {
        return { kind: "bpas", valid: false, reason: `truncated: ${buf.byteLength} bytes for ${frames} frames` };
      }
      const ch1 = new Float32Array(buf, HEADER_BYTES, frames);
      const hasCh2 = buf.byteLength >= HEADER_BYTES + 2 * bytesPerCh;
      const ch2 = hasCh2 ? new Float32Array(buf, HEADER_BYTES + bytesPerCh, frames) : ch1;
      return { kind: "bpas", valid: true, frames, ch1, ch2, mono: !hasCh2 };
    }
    if (magic === "BPMC") {
      const numChannels = view.getUint16(4, true);
      const frames = view.getUint16(6, true);
      if (numChannels === 0 || frames === 0) return { kind: "bpmc", valid: false, reason: "empty packet" };
      const need = HEADER_BYTES + numChannels * frames * 4;
      if (buf.byteLength < need) {
        return { kind: "bpmc", valid: false, reason: `truncated: ${buf.byteLength} of ${need} bytes` };
      }
      const channels = new Array(numChannels);
      for (let c = 0; c < numChannels; c++) {
        channels[c] = new Float32Array(buf, HEADER_BYTES + c * frames * 4, frames);
      }
      return { kind: "bpmc", valid: true, frames, numChannels, channels };
    }
    return null;
  }

  // JSON text frame -> object with a string "type", or null.
  function parseBridgeMessage(data) {
    if (typeof data !== "string") return null;
    try {
      const msg = JSON.parse(data);
      return msg && typeof msg === "object" && !Array.isArray(msg) && typeof msg.type === "string" ? msg : null;
    } catch (_) {
      return null;
    }
  }

  // Serialized command for the bridge. Unknown commands throw (typos fail loudly, not silently).
  function bridgeCommand(type, fields) {
    if (!COMMANDS.includes(type)) throw new Error(`Unknown bridge command: ${type}`);
    return JSON.stringify(Object.assign({}, fields || {}, { type }));
  }

  // One dispatcher for bridge sockets: text frames by message type, binary frames by packet kind
  // ("bpas" | "bpmc"). Malformed frames are ignored. Returns what was handled (or null).
  function createBridgeMessageRouter(handlers = {}) {
    return function route(data) {
      if (typeof data === "string") {
        const msg = parseBridgeMessage(data);
        if (!msg) return null;
        const fn = handlers[msg.type] || handlers.text;
        if (fn) fn(msg);
        return msg.type;
      }
      const pkt = parseBridgePacket(data);
      if (!pkt) return null;
      if (pkt.valid && handlers[pkt.kind]) handlers[pkt.kind](pkt, data);
      return pkt.kind;
    };
  }

  // Compares the bridge's hello (bridge-info) with this page. Older bridges keep working (audio and routing
  // are unchanged) but lack capture stats; a newer bridge means this page is stale.
  function checkBridgeVersion(info) {
    const raw = Number(info && info.protocolVersion);
    const version = Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
    const bridgeVersion = (info && info.bridgeVersion) || null;
    if (version < BRIDGE_PROTOCOL_VERSION) {
      return {
        ok: false,
        level: "outdated",
        version,
        bridgeVersion,
        message:
          "The local audio bridge on this laptop is an older version. Audio still works, but update it " +
          "(git pull, then restart scripts/local_asio_bridge.py) to get bit-exact stems, the recordings folder " +
          "on the SSD, and dropout / clock monitoring."
      };
    }
    if (version > BRIDGE_PROTOCOL_VERSION) {
      return {
        ok: false,
        level: "newer",
        version,
        bridgeVersion,
        message: "The local audio bridge is newer than this studio page. Reload the page (Ctrl+F5)."
      };
    }
    return { ok: true, level: "ok", version, bridgeVersion, message: "" };
  }

  // Test / tooling helpers mirroring the Python packers.
  function packBpas(ch1, ch2) {
    const frames = ch1.length;
    const out = new ArrayBuffer(HEADER_BYTES + frames * 4 * (ch2 ? 2 : 1));
    const view = new DataView(out);
    "BPAS".split("").forEach((c, i) => view.setUint8(i, c.charCodeAt(0)));
    view.setUint32(4, frames, true);
    new Float32Array(out, HEADER_BYTES, frames).set(ch1);
    if (ch2) new Float32Array(out, HEADER_BYTES + frames * 4, frames).set(ch2);
    return out;
  }

  function packBpmc(channels) {
    const frames = channels[0] ? channels[0].length : 0;
    const out = new ArrayBuffer(HEADER_BYTES + channels.length * frames * 4);
    const view = new DataView(out);
    "BPMC".split("").forEach((c, i) => view.setUint8(i, c.charCodeAt(0)));
    view.setUint16(4, channels.length, true);
    view.setUint16(6, frames, true);
    channels.forEach((ch, c) => new Float32Array(out, HEADER_BYTES + c * frames * 4, frames).set(ch));
    return out;
  }

  return {
    BRIDGE_PROTOCOL_VERSION,
    BRIDGE_URL,
    bridgeUrl,
    COMMANDS,
    createBridgeMessageRouter,
    parseBridgePacket,
    parseBridgeMessage,
    bridgeCommand,
    checkBridgeVersion,
    packBpas,
    packBpmc
  };
});
