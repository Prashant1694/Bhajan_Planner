"""Bridge wire protocol. Documented in docs/bridge-protocol.md; the studio parses it with
public/js/live-stream-bridge-protocol.js (tests check both sides against each other).

Binary packets (little-endian):
  BPAS  "BPAS" u32 frames | f32[frames] CH1 | f32[frames] CH2
  BPMC  "BPMC" u16 channels u16 frames | f32[frames] per physical pin (planar)
"""
import struct

# Bump when the hello / telemetry / command contract changes in a way the studio must know about.
#   1 = original "BPAS-v1" bridge (no version number in the hello)
#   2 = protocolVersion + capabilities in the hello, capture stats in input-levels / pong
PROTOCOL_VERSION = 2
BRIDGE_VERSION = "2026.11.27"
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
