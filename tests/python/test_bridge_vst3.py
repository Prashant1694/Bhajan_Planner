"""VST3 hosting in the bridge: plugin discovery, which paths may be loaded, the worker's frame protocol and
latency flush, and that a crashing or hanging plugin only takes its own worker process down."""
import base64
import importlib.util
import io
import os
import struct
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))

from bp_bridge import vst3_host  # noqa: E402
from bp_bridge.vst3_host import Vst3Error, Vst3Host, is_allowed, scan  # noqa: E402
from bp_bridge.vst3_worker import PluginRunner, apply_state, describe, read_frame, serve, write_frame  # noqa: E402

HAVE_NUMPY = importlib.util.find_spec("numpy") is not None
HAVE_PEDALBOARD = importlib.util.find_spec("pedalboard") is not None


def floats(values):
    return struct.pack(f"<{len(values)}f", *values)


def unfloats(data):
    return list(struct.unpack(f"<{len(data) // 4}f", data))


class FakeParam:
    def __init__(self, name, raw):
        self.name = name
        self.raw_value = raw
        self.string_value = f"{raw:.2f}"
        self.label = "dB"


class LatentPlugin:
    """Delays by `latency` samples and holds that many back, the way a look-ahead plugin does."""

    name = "Latent"
    manufacturer_name = "Test"
    is_effect = True

    def __init__(self, latency=5, gain=2.0):
        self.latency = latency
        self.gain = gain
        self.parameters = {"gain": FakeParam("Gain", 0.5)}
        self._state = b"\x01\x02"
        self._held = None
        self._skipped = 0

    @property
    def raw_state(self):
        return self._state

    @raw_state.setter
    def raw_state(self, value):
        self._state = bytes(value)

    @property
    def reported_latency_samples(self):
        return self.latency

    def reset(self):
        self._held = None
        self._skipped = 0

    def process(self, block, sample_rate, reset=True):
        import numpy as np

        if self._held is None:
            self._held = np.zeros((block.shape[0], 0), dtype=np.float32)
        joined = np.concatenate([self._held, block * self.gain], axis=1)
        # the first `latency` output samples never come out (the caller sees aligned audio)
        ready = joined.shape[1] - self.latency
        if ready <= 0:
            self._held = joined
            return np.zeros((block.shape[0], 0), dtype=np.float32)
        out = joined[:, :ready]
        self._held = joined[:, ready:]
        return out.astype(np.float32)


class DiscoveryTests(unittest.TestCase):
    def test_scan_finds_files_and_bundles_without_looking_inside_bundles(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / "Alpha.vst3").write_bytes(b"x")
            (base / "vendor").mkdir()
            (base / "vendor" / "beta.VST3").write_bytes(b"x")
            bundle = base / "Gamma.vst3" / "Contents" / "x86_64-win"
            bundle.mkdir(parents=True)
            (bundle / "Gamma.vst3").write_bytes(b"x")
            (base / "readme.txt").write_text("no")
            found = scan([base, base / "missing"])
            self.assertEqual([p["name"] for p in found], ["Alpha", "beta", "Gamma"])
            self.assertTrue(all(Path(p["path"]).exists() for p in found))

    def test_only_vst3_paths_inside_the_allowed_folders_may_load(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as other:
            ok = Path(tmp) / "Good.vst3"
            ok.write_bytes(b"x")
            outside = Path(other) / "Evil.vst3"
            outside.write_bytes(b"x")
            dll = Path(tmp) / "thing.dll"
            dll.write_bytes(b"x")
            self.assertTrue(is_allowed(str(ok), [tmp]))
            self.assertFalse(is_allowed(str(outside), [tmp]))
            self.assertFalse(is_allowed(str(Path(tmp) / ".." / Path(other).name / "Evil.vst3"), [tmp]))
            self.assertFalse(is_allowed(str(dll), [tmp]))
            self.assertFalse(is_allowed(str(Path(tmp) / "Missing.vst3"), [tmp]))

            host = Vst3Host(search_dirs=[tmp])
            with self.assertRaises(Vst3Error) as ctx:
                host.open(str(outside))
            self.assertIn(ctx.exception.code, ("forbidden", "unavailable"))

    def test_default_folders_follow_the_vst3_standard(self):
        win = vst3_host.default_search_dirs({"CommonProgramFiles": r"C:\Program Files\Common Files", "LOCALAPPDATA": r"C:\Users\x\AppData\Local"}, "win32")
        self.assertEqual(str(win[0]), str(Path(r"C:\Program Files\Common Files") / "VST3"))
        self.assertEqual(len(win), 2)

    def test_added_folders_are_remembered_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            host = Vst3Host(search_dirs=[])
            self.assertEqual(len(host.add_dir(tmp)), 1)
            self.assertEqual(len(host.add_dir(tmp)), 1)
            with self.assertRaises(Vst3Error):
                host.add_dir(str(Path(tmp) / "nope"))
            self.assertIn("folders", host.status())


class WorkerTests(unittest.TestCase):
    def test_frames_round_trip_and_reject_garbage(self):
        buf = io.BytesIO()
        write_frame(buf, {"cmd": "process", "last": True}, b"\x00\x01\x02\x03")
        write_frame(buf, {"cmd": "quit"})
        buf.seek(0)
        msg, data = read_frame(buf)
        self.assertEqual((msg, data), ({"cmd": "process", "last": True}, b"\x00\x01\x02\x03"))
        self.assertEqual(read_frame(buf), ({"cmd": "quit"}, b""))
        self.assertIsNone(read_frame(buf))
        self.assertIsNone(read_frame(io.BytesIO(struct.pack("<I", 1 << 30))))
        self.assertIsNone(read_frame(io.BytesIO(struct.pack("<I", 5) + b"ab")))

    def test_state_and_parameters_are_applied_and_described(self):
        plugin = LatentPlugin()
        apply_state(plugin, {"state": base64.b64encode(b"\x09\x08").decode(), "params": {"gain": 3.0, "missing": 0.1}})
        self.assertEqual(plugin.raw_state, b"\x09\x08")
        self.assertEqual(plugin.parameters["gain"].raw_value, 1.0)
        info = describe(plugin)
        self.assertEqual(info["name"], "Latent")
        self.assertEqual(info["latencySamples"], 5)
        self.assertEqual(info["parameters"][0]["id"], "gain")
        self.assertEqual(base64.b64decode(info["state"]), b"\x09\x08")

    @unittest.skipUnless(HAVE_NUMPY, "numpy is not installed")
    def test_streaming_returns_everything_aligned_once_flushed(self):
        runner = PluginRunner(loader=lambda path, msg: LatentPlugin(latency=5, gain=2.0))
        runner.load({"path": "x", "sampleRate": 48000, "channels": 2})
        frames = [[i / 100.0, -i / 100.0] for i in range(1, 21)]
        flat = [v for f in frames for v in f]
        a = runner.process(floats(flat[:8]), False)       # 4 frames in: all held back
        b = runner.process(floats(flat[8:24]), False)     # 8 more
        c = runner.process(floats(flat[24:]), True)       # the rest, then flush
        self.assertEqual(len(a), 0)
        out = unfloats(a + b + c)
        self.assertEqual(len(out), len(flat))
        # aligned: output frame k is input frame k (doubled); nothing shifted by the latency
        for got, want in zip(out, flat):
            self.assertAlmostEqual(got, want * 2.0, places=6)

    @unittest.skipUnless(HAVE_NUMPY, "numpy is not installed")
    def test_serve_reports_plugin_errors_and_keeps_going(self):
        class Boom(LatentPlugin):
            def process(self, block, sample_rate, reset=True):
                raise RuntimeError("plugin blew up")

        inp = io.BytesIO()
        write_frame(inp, {"cmd": "process"}, floats([0.0, 0.0]))            # before load
        write_frame(inp, {"cmd": "load", "path": "x", "channels": 2})
        write_frame(inp, {"cmd": "process"}, floats([0.1, 0.1]))
        write_frame(inp, {"cmd": "nonsense"})
        write_frame(inp, {"cmd": "quit"})
        inp.seek(0)
        out = io.BytesIO()
        serve(inp, out, PluginRunner(loader=lambda path, msg: Boom()))
        out.seek(0)
        replies = []
        while True:
            frame = read_frame(out)
            if frame is None:
                break
            replies.append(frame[0])
        self.assertEqual([r["ok"] for r in replies], [False, True, False, False, True])
        self.assertIn("plugin blew up", replies[2]["error"])


FAKE_WORKER = textwrap.dedent(
    """
    import os, sys, time
    sys.path.insert(0, {scripts!r})
    from bp_bridge.vst3_worker import read_frame, write_frame
    inp = os.fdopen(os.dup(sys.stdin.fileno()), "rb")
    out = os.fdopen(os.dup(sys.stdout.fileno()), "wb")
    if os.name == "nt":
        import msvcrt
        msvcrt.setmode(inp.fileno(), os.O_BINARY)
        msvcrt.setmode(out.fileno(), os.O_BINARY)
    while True:
        frame = read_frame(inp)
        if frame is None:
            break
        msg, data = frame
        cmd = msg.get("cmd")
        if cmd == "load":
            write_frame(out, {{"ok": True, "plugin": {{"name": "Fake", "parameters": [], "state": "", "latencySamples": 0}}}})
        elif cmd == "process":
            if data[:4] == b"DIE!":
                os._exit(3)
            if data[:4] == b"HANG":
                time.sleep(60)
            write_frame(out, {{"ok": True}}, bytes(reversed(data)))
        elif cmd == "quit":
            write_frame(out, {{"ok": True}})
            break
        else:
            write_frame(out, {{"ok": False, "error": "nope"}})
    """
)


class HostTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        self.plugin = base / "Fake.vst3"
        self.plugin.write_bytes(b"x")
        worker = base / "fake_worker.py"
        scripts = str(Path(__file__).resolve().parents[2] / "scripts")
        worker.write_text(FAKE_WORKER.format(scripts=scripts), encoding="utf-8")
        self.host = Vst3Host(search_dirs=[base], worker_command=[sys.executable, "-u", str(worker)])
        self.addCleanup(self.host.close_all)
        self._real = vst3_host.availability
        vst3_host.availability = lambda: {"available": True, "reason": ""}
        self.addCleanup(lambda: setattr(vst3_host, "availability", self._real))

    def test_open_process_close(self):
        opened = self.host.open(str(self.plugin), sample_rate=48000, channels=2)
        self.assertEqual(opened["plugin"]["name"], "Fake")
        sid = opened["session"]
        data = floats([0.1, 0.2, 0.3, 0.4])
        self.assertEqual(self.host.process(sid, data), bytes(reversed(data)))
        with self.assertRaises(Vst3Error) as ctx:
            self.host.process(sid, b"\x00" * 6)                     # not whole stereo frames
        self.assertEqual(ctx.exception.code, "invalid")
        self.assertEqual(self.host.close(sid), {"closed": True})
        with self.assertRaises(Vst3Error) as ctx:
            self.host.process(sid, data)
        self.assertEqual(ctx.exception.code, "closed")

    def test_a_crashing_plugin_ends_only_its_own_session(self):
        a = self.host.open(str(self.plugin))["session"]
        b = self.host.open(str(self.plugin))["session"]
        with self.assertRaises(Vst3Error) as ctx:
            self.host.process(a, b"DIE!" + b"\x00" * 4)
        self.assertEqual(ctx.exception.code, "crashed")
        data = floats([0.5, 0.25])
        self.assertEqual(self.host.process(b, data), bytes(reversed(data)), "the other plugin keeps working")
        with self.assertRaises(Vst3Error):
            self.host.process(a, data)

    def test_a_hanging_plugin_is_stopped_after_the_timeout(self):
        old = vst3_host.PROCESS_TIMEOUT
        sid = self.host.open(str(self.plugin))["session"]
        session = self.host._get(sid)
        try:
            with self.assertRaises(Vst3Error) as ctx:
                session.request({"cmd": "process"}, b"HANG" + b"\x00" * 4, timeout=0.5)
            self.assertEqual(ctx.exception.code, "timeout")
            self.assertFalse(session.alive)
        finally:
            vst3_host.PROCESS_TIMEOUT = old

    def test_session_limit_and_idle_cleanup(self):
        now = [0.0]
        self.host._clock = lambda: now[0]
        ids = [self.host.open(str(self.plugin))["session"] for _ in range(vst3_host.MAX_SESSIONS)]
        with self.assertRaises(Vst3Error) as ctx:
            self.host.open(str(self.plugin))
        self.assertEqual(ctx.exception.code, "busy")
        for sid in ids:
            self.host._get(sid).last_used = -vst3_host.IDLE_SECONDS - 1
        again = self.host.open(str(self.plugin))                    # the idle ones are reaped first
        self.assertEqual(self.host.status()["sessions"], 1)
        self.host.close(again["session"])

    def test_describe_runs_and_closes_a_worker(self):
        info = self.host.describe(str(self.plugin))
        self.assertEqual(info["name"], "Fake")
        self.assertEqual(self.host.status()["sessions"], 0)


@unittest.skipUnless(HAVE_PEDALBOARD and HAVE_NUMPY, "pedalboard is not installed")
class RealPedalboardTests(unittest.TestCase):
    """End to end through the real worker process, with one of pedalboard's own effects standing in for a VST3."""

    def test_audio_through_a_real_worker_matches_processing_in_one_go(self):
        import numpy as np
        import pedalboard

        host = Vst3Host(search_dirs=[], allow_builtin=True)
        self.addCleanup(host.close_all)
        sr = 48000
        t = np.arange(sr) / sr
        x = np.stack([0.3 * np.sin(2 * np.pi * 440 * t), 0.2 * np.sin(2 * np.pi * 660 * t)]).astype(np.float32)
        opened = host.open("builtin:Reverb", sample_rate=sr, channels=2)
        self.assertEqual(opened["plugin"]["name"], "Reverb")
        outs = []
        step = 8192
        for off in range(0, sr, step):
            chunk = np.ascontiguousarray(x[:, off:off + step].T).astype("<f4").tobytes()
            outs.append(host.process(opened["session"], chunk, last=off + step >= sr))
        y = np.frombuffer(b"".join(outs), dtype="<f4").reshape(-1, 2).T
        ref = pedalboard.Reverb().process(x, sr)
        self.assertEqual(y.shape, ref.shape)
        self.assertLess(float(np.abs(y - ref).max()), 1e-6)
        self.assertGreater(float(np.abs(y - x).max()), 0.01, "the effect really was applied")
        with self.assertRaises(Vst3Error):
            Vst3Host(search_dirs=[]).open("builtin:Reverb")          # test hook is off by default


if __name__ == "__main__":
    unittest.main()
