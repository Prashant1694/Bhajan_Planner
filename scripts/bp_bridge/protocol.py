"""Bridge wire protocol. Documented in docs/bridge-protocol.md; the studio parses it with
public/js/live-stream-bridge-protocol.js (tests check both sides against each other).

Binary packets (little-endian):
  BPAS  "BPAS" u32 frames | f32[frames] CH1 | f32[frames] CH2
  BPMC  "BPMC" u16 channels u16 frames | f32[frames] per physical pin (planar)
  BPFR  "BPFR" u32 request id | file bytes                       (bridge -> studio, storage read reply)
  BPFW  "BPFW" u32 request id | u32 json length | json | bytes   (studio -> bridge, storage write)
"""
import json
import struct

# Bump when the hello / telemetry / command contract changes in a way the studio must know about.
#   1 = original "BPAS-v1" bridge (no version number in the hello)
#   2 = protocolVersion + capabilities in the hello, capture stats in input-levels / pong
#   3 = bit-exact stem recording in the bridge + the recordings-folder storage channel (?mode=storage)
PROTOCOL_VERSION = 3
BRIDGE_VERSION = "2026.11.30.1"
LEGACY_PROTOCOL_NAME = "BPAS-v1"
CAPABILITIES = (
    "bpas",
    "bpmc",
    "input-levels",
    "routing",
    "select-device",
    "refresh-devices",
    "asio-panel",
    "capture-stats",
    "record-stems",
    "storage",
    "vst3",
    "hash",
    "capture-on-demand",  # the interface opens while a studio is connected or a recording runs
    "shutdown",           # the launcher may ask the bridge to stop (local programs only, never while recording)
    "trash",              # "delete" moves a session folder to Deleted/ in one rename
    "adopt-swaps",        # crash recovery keeps a browser-written part that was still a swap file
)


def version_fields():
    """Fields every bridge-info (hello) message carries."""
    return {
        "protocol": LEGACY_PROTOCOL_NAME,
        "protocolVersion": PROTOCOL_VERSION,
        "bridgeVersion": BRIDGE_VERSION,
        "capabilities": list(CAPABILITIES),
    }


def pack_bpas_packet(ch1_floats, ch2_floats):
    frames = len(ch1_floats)
    header = struct.pack("<4sI", b"BPAS", frames)
    fmt = f"<{frames}f"
    payload1 = struct.pack(fmt, *ch1_floats)
    payload2 = struct.pack(fmt, *ch2_floats) if ch2_floats is not None else b""
    return header + payload1 + payload2


def pack_bpmc_packet(channel_arrays, frames):
    """Packs N-channel raw hardware Float32 planar audio frames (magic='BPMC', num_ch u16, frames u16)."""
    n_ch = len(channel_arrays)
    nf = int(frames)
    header = struct.pack("<4sHH", b"BPMC", n_ch, nf)
    fmt = f"<{nf}f"
    payload = b"".join(struct.pack(fmt, *(ch[:nf])) for ch in channel_arrays)
    return header + payload


def pack_file_read_reply(request_id, data):
    return struct.pack("<4sI", b"BPFR", int(request_id) & 0xFFFFFFFF) + bytes(data)


def parse_file_write(payload):
    """Returns (header dict, data bytes) for a BPFW frame, or None if it is not one / is malformed."""
    if len(payload) < 12 or payload[0:4] != b"BPFW":
        return None
    request_id, json_len = struct.unpack("<II", payload[4:12])
    if json_len > 16384 or 12 + json_len > len(payload):
        return None
    try:
        header = json.loads(bytes(payload[12 : 12 + json_len]).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(header, dict):
        return None
    header["id"] = request_id
    return header, bytes(payload[12 + json_len :])
