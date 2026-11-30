"""Audit P7.14 on the bridge: the ASIO capture child's stderr is drained (an unread pipe fills and blocks the
child's next write: the capture froze), the blocks it drops reach the bridge's counts once, a driver reset ends
the capture as disconnected (the bridge opens the interface again), and a device refresh does not probe the driver
that is capturing (a second client could disturb or reset it).

Run: python -m unittest discover -s tests/python   (also run by tests/bridgePython.test.js via npm test)
"""
import importlib.util
import json
import os
import queue
import subprocess
import sys
import threading
import unittest
from unittest import mock

BRIDGE_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "local_asio_bridge.py")
_spec = importlib.util.spec_from_file_location("local_asio_bridge_p714", BRIDGE_PATH)
bridge = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bridge)


class StderrDrainTests(unittest.TestCase):
    def test_a_child_writing_a_lot_to_stderr_is_not_blocked(self):
        code = "import sys; sys.stderr.write('x' * 400000); sys.stderr.flush(); sys.stdout.write('done'); sys.stdout.flush()"
        proc = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            err_thread, tail = bridge._drain_tail(proc.stderr)
            got = []
            reader = threading.Thread(target=lambda: got.append(proc.stdout.read()), daemon=True)
            reader.start()
            reader.join(timeout=20)
            self.assertEqual(got, [b"done"], "the child stayed blocked on its stderr")
            err_thread.join(timeout=5)
            self.assertEqual(bytes(tail), b"x" * 8192, "only the last 8 KB are kept")
        finally:
            if proc.poll() is None:
                proc.kill()
            proc.wait(timeout=10)
            for stream in (proc.stdout, proc.stderr):
                try:
                    stream.close()
                except Exception:
                    pass


# A stand-in for the ASIO capture child: a flood of warnings on stderr first (more than a pipe holds), then the
# ready status and a few audio blocks on stdout, then it waits to be stopped.
FAKE_CHILD = r"""
import json, struct, sys
sys.stderr.write("driver warning " * 30000)
sys.stderr.flush()
out = sys.stdout.buffer
meta = json.dumps({"ok": True, "channels": 2, "bufSize": 4}).encode()
out.write(b"BPST" + struct.pack("<I", len(meta)) + meta)
for _ in range(5):
    out.write(b"BPCH" + struct.pack("<II", 2, 4) + struct.pack("<8f", *([0.25] * 8)))
out.flush()
sys.stdin.readline()
"""


class CaptureWorkerTests(unittest.TestCase):
    def test_the_capture_runs_while_the_child_floods_its_stderr(self):
        real_popen = subprocess.Popen

        def fake_popen(_args, **kw):
            return real_popen([sys.executable, "-c", FAKE_CHILD], **kw)

        pcm = queue.Queue(maxsize=64)
        stats = {"droppedFrames": 0}
        stop = threading.Event()
        with mock.patch.object(bridge.subprocess, "Popen", side_effect=fake_popen):
            thread, err = bridge._start_asio_com_capture(
                {"name": "Fake ASIO", "clsid": "{FAKE}", "maxInputChannels": 2}, 48000, pcm, stats,
                {"ch1": "0", "ch2": "1"}, stop, threading.Event()
            )
        try:
            self.assertIsNone(err)
            got = []
            try:
                got.append(pcm.get(timeout=10))
            except queue.Empty:
                pass
            self.assertEqual(len(got), 1, "no audio arrived: the child stayed blocked on its stderr")
        finally:
            stop.set()
            thread.join(timeout=10)


class ChildStatusTests(unittest.TestCase):
    def test_drops_are_counted_once_from_the_childs_running_totals(self):
        stats = {"droppedFrames": 10, "droppedBlocks": 1}
        seen = {"frames": 0, "blocks": 0}
        self.assertEqual(bridge._apply_capture_child_status({"ok": True, "channels": 2}, stats, seen), "ready")
        self.assertEqual(bridge._apply_capture_child_status({"ok": True, "droppedFrames": 512, "droppedBlocks": 1}, stats, seen), "drops")
        self.assertEqual(bridge._apply_capture_child_status({"ok": True, "droppedFrames": 1536, "droppedBlocks": 3}, stats, seen), "drops")
        self.assertEqual((stats["droppedFrames"], stats["droppedBlocks"]), (10 + 1536, 1 + 3))
        self.assertEqual(bridge._apply_capture_child_status({"ok": True, "droppedFrames": 1536, "droppedBlocks": 3}, stats, seen), "drops")
        self.assertEqual((stats["droppedFrames"], stats["droppedBlocks"]), (10 + 1536, 1 + 3), "a repeated total adds nothing")

    def test_a_driver_reset_ends_the_capture_as_disconnected(self):
        stats = {}
        kind = bridge._apply_capture_child_status({"ok": False, "reset": True, "error": "The driver was reset."}, stats, {})
        self.assertEqual(kind, "reset")
        self.assertTrue(stats["disconnected"], "the bridge opens the interface again")
        self.assertEqual(stats["warning"], "The driver was reset.")

    def test_a_driver_error_is_not_a_disconnect(self):
        stats = {}
        self.assertEqual(bridge._apply_capture_child_status({"ok": False, "error": "no such driver"}, stats, {}), "error")
        self.assertFalse(stats.get("disconnected"))
        self.assertEqual(stats["warning"], "no such driver")


DRIVERS = [
    {"name": "Focusrite USB ASIO", "clsid": "{AAAA-1}", "dllPath": "C:\\Program Files\\Focusrite\\asio.dll"},
    {"name": "Other ASIO", "clsid": "{BBBB-2}", "dllPath": "C:\\Program Files\\Other\\asio.dll"},
]


def probe_result(args, **_kw):
    return subprocess.CompletedProcess(
        args, 0, stdout=json.dumps({"ok": True, "channels": 2, "pinNames": ["In 1", "In 2"], "sampleRate": 48000}), stderr=""
    )


class DriverInUseTests(unittest.TestCase):
    def setUp(self):
        self.saved = bridge.list_audio_devices

    def tearDown(self):
        bridge.list_audio_devices = self.saved

    def test_the_driver_capturing_is_not_probed_and_keeps_its_entry(self):
        probed = []

        def fake_run(args, **kw):
            probed.append(args[-1])
            return probe_result(args, **kw)

        in_use = {"id": "asio:Focusrite USB ASIO", "clsid": "{aaaa-1}", "name": "Focusrite (capturing)", "backend": "asio_com", "maxInputChannels": 4}
        with mock.patch.object(bridge, "enumerate_windows_asio_registry", return_value=DRIVERS), \
                mock.patch.object(bridge.subprocess, "run", side_effect=fake_run), \
                mock.patch.object(bridge.sys, "platform", "win32"):
            out = bridge._enumerate_asio_com_devices(in_use=in_use)
            everyone = bridge._enumerate_asio_com_devices()
        self.assertEqual(probed[:1], ["{BBBB-2}"], "only the other driver was probed while capturing")
        self.assertEqual([d["name"] for d in out], ["Focusrite (capturing)", "Other ASIO (In 1, In 2)"])
        self.assertEqual(probed[1:], ["{AAAA-1}", "{BBBB-2}"], "with nothing capturing, every driver is probed")
        self.assertEqual(len(everyone), 2)

    def test_a_refresh_names_the_asio_device_being_captured(self):
        asio = {"id": "asio:Focusrite USB ASIO", "clsid": "{AAAA-1}", "name": "Focusrite USB ASIO", "backend": "asio_com",
                "deviceCategory": "external_interface", "maxInputChannels": 2}
        ctl = bridge._ActiveCaptureController([dict(asio)], dict(asio), 48000, 512, queue.Queue(), {}, {"ch1": "0", "ch2": "1"})
        seen = []
        bridge.list_audio_devices = lambda include_loopback=False, in_use=None: seen.append(in_use) or [dict(asio)]
        ctl.running = True
        ctl.refresh_devices(True, False, keep_selected=True)
        ctl.running = False
        ctl.refresh_devices(True, False, keep_selected=True)
        ctl.running = True
        ctl.stats["disconnected"] = True
        ctl.refresh_devices(True, False, keep_selected=True)
        self.assertEqual(seen[0] and seen[0]["clsid"], "{AAAA-1}", "capturing: its driver is named")
        self.assertIsNone(seen[1], "not capturing: every driver may be probed")
        self.assertIsNone(seen[2], "disconnected: probed again to find it")


class HotplugBackoffTests(unittest.TestCase):
    """Audit P7.15: a disconnected capture is retried with a growing pause, not every 1.5 s forever."""

    def test_a_lasting_disconnect_is_retried_less_and_less_often(self):
        backoff = {}
        times = [t * 1.5 for t in range(0, 60)]  # the loop wakes every 1.5 s for 90 s
        refreshed = [t for t in times if bridge.hotplug_should_refresh(False, True, t, backoff)]
        self.assertEqual(refreshed[:5], [0.0, 1.5, 4.5, 10.5, 22.5], "1.5 s, 3 s, 6 s, 12 s apart")
        gaps = [b - a for a, b in zip(refreshed, refreshed[1:])]
        self.assertTrue(all(g <= 31.5 for g in gaps), "never more than 30 s apart")
        self.assertLess(len(refreshed), 10, f"{len(refreshed)} listings in 90 s, not 60")

    def test_a_device_change_refreshes_at_once_and_resets_the_pause(self):
        backoff = {}
        for t in (0.0, 1.5, 4.5, 10.5):
            bridge.hotplug_should_refresh(False, True, t, backoff)
        self.assertTrue(bridge.hotplug_should_refresh(True, True, 12.0, backoff), "an endpoint change: at once")
        self.assertTrue(bridge.hotplug_should_refresh(False, True, 12.0, backoff), "and the pause starts again")
        self.assertFalse(bridge.hotplug_should_refresh(False, True, 12.1, backoff))

    def test_nothing_is_listed_while_connected_and_unchanged(self):
        backoff = {}
        self.assertFalse(bridge.hotplug_should_refresh(False, False, 5.0, backoff))
        self.assertTrue(bridge.hotplug_should_refresh(True, False, 6.5, backoff))


if __name__ == "__main__":
    unittest.main()
