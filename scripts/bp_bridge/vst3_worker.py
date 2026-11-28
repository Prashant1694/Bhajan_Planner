"""One VST3 plugin in its own process.

The bridge starts this file as a child process for every plugin it hosts (see vst3_host.py). A plugin that
crashes or hangs then takes down only this process; the bridge, and a recording in progress, carry on.

Talks to the bridge over stdin/stdout in frames:  u32 json length | json | u32 data length | data
(little-endian). Anything the plugin prints goes to stderr, so it cannot corrupt the frames.

Commands ({"cmd": ...}):
  load     path, pluginName?, state? (base64), params? {id: 0..1}, sampleRate, channels  -> description
  state    state?, params?                                                               -> description
  editor   opens the plugin's own window; returns when it is closed                      -> description
  process  data = interleaved float32; last? flushes the plugin's latency               -> data (same format)
  reset                                                                                  -> ok
  quit

Audio is streamed in chunks; a plugin with latency returns less than it was given until the final chunk
(`last`), which flushes the remainder, so the total returned always equals the total sent and stays aligned.

Needs the `pedalboard` package (pip install pedalboard). This file has no other bridge imports on purpose.
"""

import base64
import json
import os
import struct
import sys

MAX_JSON = 8 * 1024 * 1024
MAX_DATA = 256 * 1024 * 1024
BUILTIN_PREFIX = "builtin:"  # pedalboard's own effects, for tests only (BP_VST3_ALLOW_BUILTIN=1)


def _read_exact(stream, n):
    chunks = []
    left = n
    while left > 0:
        part = stream.read(left)
        if not part:
            return None
        chunks.append(part)
        left -= len(part)
    return b"".join(chunks)


def read_frame(stream):
    """Returns (message dict, data bytes), or None at end of stream / on a malformed frame."""
    head = _read_exact(stream, 4)
    if head is None:
        return None
    (json_len,) = struct.unpack("<I", head)
    if json_len > MAX_JSON:
        return None
    raw = _read_exact(stream, json_len)
    if raw is None:
        return None
    size = _read_exact(stream, 4)
    if size is None:
        return None
    (data_len,) = struct.unpack("<I", size)
    if data_len > MAX_DATA:
        return None
    data = _read_exact(stream, data_len) if data_len else b""
    if data is None:
        return None
    try:
        msg = json.loads(raw.decode("utf-8"))
    except Exception:
        return None
    return (msg if isinstance(msg, dict) else {}), data


def write_frame(stream, msg, data=b""):
    raw = json.dumps(msg).encode("utf-8")
    stream.write(struct.pack("<I", len(raw)))
    stream.write(raw)
    stream.write(struct.pack("<I", len(data)))
    if data:
        stream.write(data)
    stream.flush()


def describe(plugin):
    """What the studio needs to show and store for a plugin."""
    params = []
    for key, p in (getattr(plugin, "parameters", None) or {}).items():
        try:
            params.append(
                {
                    "id": str(key),
                    "name": str(getattr(p, "name", key)),
                    "value": float(getattr(p, "raw_value", 0.0)),
                    "text": str(getattr(p, "string_value", "")),
                    "units": str(getattr(p, "label", "") or getattr(p, "units", "") or ""),
                }
            )
        except Exception:
            continue
    state = ""
    try:
        raw = getattr(plugin, "raw_state", None)
        if raw:
            state = base64.b64encode(bytes(raw)).decode("ascii")
    except Exception:
        state = ""
    latency = 0
    try:
        latency = int(getattr(plugin, "reported_latency_samples", 0) or 0)
    except Exception:
        latency = 0
    return {
        "name": str(getattr(plugin, "name", "") or type(plugin).__name__),
        "manufacturer": str(getattr(plugin, "manufacturer_name", "") or ""),
        "version": str(getattr(plugin, "version", "") or ""),
        "isEffect": bool(getattr(plugin, "is_effect", True)),
        "latencySamples": latency,
        "parameters": params,
        "state": state,
    }


def apply_state(plugin, msg):
    """Full state first (everything the plugin saves), then individual parameter values on top."""
    state = msg.get("state")
    if state:
        plugin.raw_state = base64.b64decode(state)
    values = msg.get("params")
    if isinstance(values, dict):
        table = getattr(plugin, "parameters", None) or {}
        for key, value in values.items():
            p = table.get(key)
            if p is None:
                continue
            try:
                p.raw_value = min(1.0, max(0.0, float(value)))
            except Exception:
                continue


class PluginRunner:
    """Holds one loaded plugin and streams audio through it."""

    def __init__(self, loader=None):
        self._loader = loader
        self.plugin = None
        self.sample_rate = 48000.0
        self.channels = 2
        self.fed = 0
        self.got = 0

    def load(self, msg):
        path = str(msg.get("path") or "")
        if self._loader is not None:
            self.plugin = self._loader(path, msg)
        else:
            import pedalboard  # noqa: PLC0415 (only this process needs it)

            if path.startswith(BUILTIN_PREFIX) and os.environ.get("BP_VST3_ALLOW_BUILTIN") == "1":
                self.plugin = getattr(pedalboard, path[len(BUILTIN_PREFIX):])()
            else:
                name = msg.get("pluginName") or None
                self.plugin = pedalboard.load_plugin(path, plugin_name=name) if name else pedalboard.load_plugin(path)
        self.sample_rate = float(msg.get("sampleRate") or 48000)
        self.channels = 1 if int(msg.get("channels") or 2) == 1 else 2
        apply_state(self.plugin, msg)
        self.reset()
        return describe(self.plugin)

    def reset(self):
        if self.plugin is not None and hasattr(self.plugin, "reset"):
            self.plugin.reset()
        self.fed = 0
        self.got = 0

    def process(self, data, last):
        import numpy as np  # noqa: PLC0415

        frames = len(data) // (4 * self.channels)
        outs = []
        if frames:
            block = np.frombuffer(data, dtype="<f4", count=frames * self.channels).reshape(frames, self.channels).T
            out = self.plugin.process(np.ascontiguousarray(block), self.sample_rate, reset=False)
            self.fed += frames
            self.got += out.shape[1]
            outs.append(out)
        if last:
            # Push silence until everything the plugin was holding back (its latency) has come out.
            tries = 0
            while self.got < self.fed and tries < 64:
                quiet = np.zeros((self.channels, self.fed - self.got), dtype=np.float32)
                out = self.plugin.process(quiet, self.sample_rate, reset=False)
                self.got += out.shape[1]
                outs.append(out)
                tries += 1
            if self.got < self.fed:
                outs.append(np.zeros((self.channels, self.fed - self.got), dtype=np.float32))
                self.got = self.fed
        if not outs:
            return b""
        joined = outs[0] if len(outs) == 1 else np.concatenate(outs, axis=1)
        if joined.shape[0] != self.channels:  # a mono plugin on a stereo strip, or the reverse
            joined = np.repeat(joined[:1], self.channels, axis=0)
        return np.ascontiguousarray(joined.T, dtype="<f4").tobytes()


def serve(inp, out, runner=None):
    runner = runner or PluginRunner()
    while True:
        frame = read_frame(inp)
        if frame is None:
            return
        msg, data = frame
        cmd = msg.get("cmd")
        try:
            if cmd == "quit":
                write_frame(out, {"ok": True})
                return
            if cmd == "load":
                write_frame(out, {"ok": True, "plugin": runner.load(msg)})
            elif runner.plugin is None:
                write_frame(out, {"ok": False, "error": "No plugin is loaded."})
            elif cmd == "state":
                apply_state(runner.plugin, msg)
                write_frame(out, {"ok": True, "plugin": describe(runner.plugin)})
            elif cmd == "editor":
                runner.plugin.show_editor()
                write_frame(out, {"ok": True, "plugin": describe(runner.plugin)})
            elif cmd == "process":
                result = runner.process(data, bool(msg.get("last")))
                write_frame(out, {"ok": True, "frames": len(result) // (4 * runner.channels)}, result)
            elif cmd == "reset":
                runner.reset()
                write_frame(out, {"ok": True})
            else:
                write_frame(out, {"ok": False, "error": f"Unknown command: {str(cmd)[:40]}"})
        except Exception as err:  # the plugin's fault or ours: report it, keep serving
            write_frame(out, {"ok": False, "error": f"{type(err).__name__}: {err}"})


def main():
    # Keep the frame stream clean: our stdout handle is duplicated for frames, then fd 1 is pointed at
    # stderr so that anything a plugin prints lands there.
    inp = os.fdopen(os.dup(sys.stdin.fileno()), "rb")
    out = os.fdopen(os.dup(sys.stdout.fileno()), "wb")
    try:
        os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    except Exception:
        pass
    if os.name == "nt":
        import msvcrt  # noqa: PLC0415

        msvcrt.setmode(inp.fileno(), os.O_BINARY)
        msvcrt.setmode(out.fileno(), os.O_BINARY)
    serve(inp, out)


if __name__ == "__main__":
    main()
