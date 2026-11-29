"""Audit P2.9: what a web page can and cannot make the bridge do.

- Unknown sites cannot use the laptop prompt against recording and storage: known origins are decided at
  once, the dialog has one thread of its own, one site at a time, a rate limit, and "No" as the default.
- Nothing a page writes into the recordings folder can become a plugin or a program, writes cannot claim
  space they do not fill, and the take being recorded cannot be changed.
- A routing typed as "²" no longer stops the capture thread; the bridge listens on this laptop only.
"""
import asyncio
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = os.path.join(os.path.dirname(__file__), "..", "..", "scripts")
sys.path.insert(0, SCRIPTS)

from bp_bridge import origin as origin_mod  # noqa: E402
from bp_bridge import storage, vst3_host  # noqa: E402
from bp_bridge.origin import OriginPolicy  # noqa: E402
from bp_bridge.routing import route_channels_frame  # noqa: E402
from bp_bridge.storage import RecordingsStore, StemRecorder, StorageError  # noqa: E402
from bp_bridge.vst3_host import Vst3Error, Vst3Host  # noqa: E402

PLENTY = mock.Mock(free=50 * 1024 ** 3)


class OriginPromptTests(unittest.TestCase):
    def test_known_origins_are_decided_without_a_prompt(self):
        asked = []
        policy = OriginPolicy(allowed=["https://bhajan.example"], prompt=lambda o: asked.append(o) or True)
        self.assertEqual(policy.decide(None), "allow")
        self.assertEqual(policy.decide("http://localhost:5000"), "allow")
        self.assertEqual(policy.decide("https://bhajan.example/"), "allow")
        self.assertEqual(policy.decide("null"), "deny")
        self.assertEqual(policy.decide("https://new.example"), "ask")
        for odd in ("http://x.example:99999", "http://[::1", "https://"):
            self.assertIn(policy.decide(odd), ("ask", "deny", "allow"), odd)  # never raises
        self.assertEqual(asked, [])

    def test_the_dialog_has_its_own_thread_and_shows_one_site_at_a_time(self):
        release = threading.Event()
        threads, asked = [], []

        def prompt(o):
            threads.append(threading.current_thread().name)
            asked.append(o)
            release.wait(5)
            return o == "https://studio.example"

        policy = OriginPolicy(prompt=prompt)
        results = {}

        async def main():
            first = asyncio.ensure_future(policy.check_async("https://studio.example"))
            second_tab = asyncio.ensure_future(policy.check_async("https://studio.example"))
            ticks = 0
            while not asked:
                await asyncio.sleep(0.01)
            # While the dialog is open: the loop keeps running, and another site is refused at once.
            for _ in range(5):
                await asyncio.sleep(0.01)
                ticks += 1
            results["other"] = await asyncio.wait_for(policy.check_async("https://evil.example"), 1)
            release.set()
            results["first"] = await first
            results["second"] = await second_tab
            results["ticks"] = ticks

        asyncio.run(main())
        self.assertEqual(results["other"], False, "a second site does not queue behind the dialog")
        self.assertEqual((results["first"], results["second"]), (True, True), "both tabs get the one answer")
        self.assertEqual(asked, ["https://studio.example"], "asked once")
        self.assertEqual(results["ticks"], 5)
        self.assertTrue(all(name.startswith("bp-origin-prompt") for name in threads), threads)
        self.assertTrue(policy.check("https://studio.example"), "remembered")

    def test_dialogs_are_rate_limited_and_no_holds_for_the_run(self):
        now = [1000.0]
        asked = []
        policy = OriginPolicy(prompt=lambda o: asked.append(o) and False, clock=lambda: now[0])
        for i in range(origin_mod.PROMPT_LIMIT + 3):
            self.assertFalse(policy.check(f"https://site{i}.example"))
        self.assertEqual(len(asked), origin_mod.PROMPT_LIMIT, "past the limit, sites are refused without asking")
        self.assertFalse(policy.check("https://site0.example"))
        self.assertEqual(len(asked), origin_mod.PROMPT_LIMIT, "a No is not asked again")
        now[0] += origin_mod.PROMPT_WINDOW_S + 1
        self.assertFalse(policy.check("https://later.example"))
        self.assertEqual(len(asked), origin_mod.PROMPT_LIMIT + 1, "asking resumes after the window")

    def test_no_is_the_default_button(self):
        src = Path(origin_mod.__file__).read_text(encoding="utf-8")
        self.assertIn("default=messagebox.NO", src)
        self.assertIn("def tk_choose_vst3_folder", src, "the plugin folder has a dialog of its own")


class StorageBoundsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.object(storage.shutil, "disk_usage", return_value=PLENTY)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.store = RecordingsStore(Path(self.tmp.name) / "BhajanPlanner")
        self.store.mkdir(["Recordings", "2026-11-28", "s1"])
        self.sess = ["Recordings", "2026-11-28", "s1"]

    def test_plugins_and_programs_cannot_be_written(self):
        for name in ("Evil.vst3", "evil.VST3", "x.dll", "run.exe", "go.bat", "a.ps1", "lib.so", "s.js"):
            with self.assertRaises(StorageError, msg=name) as ctx:
                self.store.write(self.sess + [name], 0, b"MZ")
            self.assertEqual(ctx.exception.code, "forbidden", name)
        with self.assertRaises(StorageError):
            self.store.mkdir(self.sess + ["Plugin.vst3"])  # a VST3 bundle is a folder
        with self.assertRaises(StorageError):
            self.store.mkdir(self.sess + ["Plugin.vst3", "Contents"])
        self.store.write(self.sess + ["master.wav"], 0, b"RIFF")
        with self.assertRaises(StorageError):
            self.store.copy(self.sess + ["master.wav"], self.sess + ["Evil.vst3"])
        with self.assertRaises(StorageError):
            self.store.move(self.sess + ["master.wav"], self.sess + ["x.dll"])
        self.assertEqual(sorted(e["name"] for e in self.store.list(self.sess)), ["master.wav"])

    def test_only_the_kinds_of_files_the_studio_makes_can_be_written(self):
        for name in ("x.scf", "lib.library-ms", "a.reg", "b.msc", "c.chm", "d.pyd", "e.ocx", "noext", "f.html"):
            with self.assertRaises(StorageError, msg=name):
                self.store.write(self.sess + [name], 0, b"x")
        for name in ("notes.json", "mix.wav", "markers.csv", "000001.part", "project.json.k3j9x2.bpswap", "Live_Reference.mp3"):
            self.store.write(self.sess + [name], 0, b"x")
        self.store.write(self.sess + ["mix.wav"], 0, b"RIFF")
        with self.assertRaises(StorageError):
            self.store.copy(self.sess + ["mix.wav"], self.sess + ["mix.scf"])
        with self.assertRaises(StorageError):
            self.store.move(self.sess + ["project.json.k3j9x2.bpswap"], self.sess + ["project.reg"])
        self.store.mkdir(self.sess + ["s1.v2"])  # folders keep their names (only plugin bundles are refused)

    def test_writes_cannot_leave_holes_or_grow_without_bounds(self):
        f = self.sess + ["render.wav"]
        self.assertEqual(self.store.write(f, 0, b"x" * 100)["size"], 100)
        self.assertEqual(self.store.write(f, 100, b"y" * 10)["size"], 110, "appending at the end")
        self.assertEqual(self.store.write(f, 0, b"RIFF")["size"], 110, "patching a header")
        with self.assertRaises(StorageError):
            self.store.write(f, 10 ** 12, b"z")  # one byte a terabyte in
        with self.assertRaises(StorageError):
            self.store.write(f, -5, b"z")
        with self.assertRaises(StorageError):
            self.store.write(f, "lots", b"z")
        with mock.patch.object(storage, "MAX_FILE_BYTES", 150):
            with self.assertRaises(StorageError) as ctx:
                self.store.write(f, 110, b"w" * 41)
            self.assertEqual(ctx.exception.code, "too_large")
        self.assertEqual(self.store.stat(f)["size"], 110)

    def test_truncate_only_shortens(self):
        f = self.sess + ["take.json"]
        self.store.write(f, 0, b"{}" * 50)
        with self.assertRaises(StorageError):
            self.store.truncate(f, 10 ** 12)
        self.assertEqual(self.store.truncate(f, 10)["size"], 10)
        self.assertEqual(self.store.truncate(self.sess + ["new.json"], 0)["size"], 0)
        with self.assertRaises(StorageError):
            self.store.truncate(self.sess + ["other.json"], 5)

    def test_writes_stop_short_of_filling_the_recordings_drive(self):
        f = self.sess + ["render.wav"]
        self.store.write(f, 0, b"x" * 100)
        low = mock.Mock(free=storage.MIN_FREE_AFTER_WRITE + 50)
        with mock.patch.object(storage.shutil, "disk_usage", return_value=low):
            with self.assertRaises(StorageError) as ctx:
                self.store.write(f, 100, b"y" * 60)
            self.assertEqual(ctx.exception.code, "no_space")
            self.assertEqual(self.store.write(f, 0, b"z" * 100)["size"], 100, "rewriting what is there is fine")


class ActiveTakeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.rec = StemRecorder(sync_seconds=0.05, free_space=lambda p: 50 * 1024 ** 3)
        self.store = RecordingsStore(Path(self.tmp.name) / "BhajanPlanner", recorder=self.rec)
        self.sess = ["Recordings", "2026-11-28", "take1"]
        self.rec.start(self.store.session_dir("2026-11-28", "take1", create=True), "2026-11-28", "take1", 48000)
        self.addCleanup(lambda: self.rec.state != "idle" and self.rec.stop())
        self.rec.feed([0.0] * 256, [0.0] * 256, 256)

    def busy(self, fn, *args):
        with self.assertRaises(StorageError) as ctx:
            fn(*args)
        self.assertEqual(ctx.exception.code, "busy", fn.__name__)

    def test_nothing_changes_the_take_while_it_records(self):
        s = self.store
        s.write(self.sess + ["notes.json"], 0, b"{}")  # other files of the session stay writable
        stem = self.sess + [storage.STEM_CH1]
        self.busy(s.write, stem, 0, b"RIFF")
        self.busy(s.truncate, stem, 0)
        self.busy(s.copy, self.sess + ["notes.json"], stem)
        self.busy(s.move, self.sess + ["notes.json"], self.sess + [storage.STEM_CH2])
        self.busy(s.move, stem, self.sess + ["stolen.wav"])
        self.busy(s.write, self.sess + [storage.RECORDING_MANIFEST], 0, b"{}")
        self.busy(s.write, self.sess + [storage.segment_name(storage.STEM_CH1, 2)], 0, b"x")  # the next segment
        self.busy(s.write, self.sess + [storage.STEM_CH1 + ".abc123.bpswap"], 0, b"x")  # a swap that would replace it
        self.busy(s.remove, stem)
        self.busy(s.remove, self.sess, True)
        self.busy(s.remove, self.sess[:2], True)  # the date folder that holds it
        self.assertTrue(Path(s.resolve(stem)).exists())

        self.rec.stop()
        s.copy(stem, self.sess + ["copy-of-ch1.wav"])  # after the take: copies are fine
        self.assertEqual(s.stat(self.sess + ["copy-of-ch1.wav"])["kind"], "file")


class Vst3FolderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        self.recordings = base / "BhajanPlanner"
        (self.recordings / "Recordings").mkdir(parents=True)
        self.plugins = base / "MyPlugins"
        self.plugins.mkdir()

    def test_a_plugin_folder_never_overlaps_the_recordings_folder(self):
        host = Vst3Host(search_dirs=[], forbidden_roots=lambda: [self.recordings])
        for bad in (self.recordings, self.recordings / "Recordings", self.recordings.parent):
            with self.assertRaises(Vst3Error, msg=str(bad)) as ctx:
                host.add_dir(str(bad))
            self.assertEqual(ctx.exception.code, "forbidden")
        self.assertEqual(host.add_dir(str(self.plugins)), [str(self.plugins.resolve())])
        self.assertTrue(host.overlaps_plugin_folder(str(self.plugins / "sub")), "the recordings chooser refuses it")
        self.assertFalse(host.overlaps_plugin_folder(str(self.recordings)))

    def test_no_plugin_loads_from_the_recordings_folder(self):
        planted = self.recordings / "Recordings" / "Evil.vst3"
        planted.write_bytes(b"x")
        # Even when the recordings folder sits inside a standard plugin folder:
        host = Vst3Host(search_dirs=[self.recordings], forbidden_roots=lambda: [self.recordings])
        real = vst3_host.availability
        vst3_host.availability = lambda: {"available": True, "reason": ""}
        self.addCleanup(lambda: setattr(vst3_host, "availability", real))
        with self.assertRaises(Vst3Error) as ctx:
            host.open(str(planted))
        self.assertEqual(ctx.exception.code, "forbidden")
        # And an added folder that later came to overlap it is left out.
        old = Vst3Host(search_dirs=[], extra_dirs=[str(self.recordings)], forbidden_roots=lambda: [self.recordings])
        self.assertEqual(old.dirs(), [])


class RoutingAndHostTests(unittest.TestCase):
    def test_digit_like_routing_does_not_stop_the_capture(self):
        ch = [[0.5] * 4, [0.25] * 4, [0.125] * 4, [1.0] * 4]
        bus1, bus2 = route_channels_frame(ch, 4, {"ch1": "²", "ch2": "stereo:¹:²"})
        self.assertEqual(bus1, [0.0] * 4, "not a channel: silence")
        self.assertEqual(bus2, [0.375] * 4, "stereo falls back to inputs 1 and 2")
        bus1, _ = route_channels_frame(ch, 4, {"ch1": "3", "ch2": "none"})
        self.assertEqual(bus1, [1.0] * 4)

    def test_the_bridge_listens_on_this_laptop_only(self):
        script = os.path.join(SCRIPTS, "local_asio_bridge.py")
        with tempfile.TemporaryDirectory() as tmp:
            # (If the check ever regressed, the bridge would start: it must then touch only temp folders.)
            env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", APPDATA=tmp)
            args = [sys.executable, "-B", script, "--host", "0.0.0.0", "--port", "0", "--no-origin-prompt",
                    "--recordings-dir", os.path.join(tmp, "rec")]
            try:
                r = subprocess.run(args, capture_output=True, text=True, timeout=20, env=env)
            except subprocess.TimeoutExpired:
                self.fail("the bridge started listening on 0.0.0.0")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("this laptop only", r.stdout)


if __name__ == "__main__":
    unittest.main()
