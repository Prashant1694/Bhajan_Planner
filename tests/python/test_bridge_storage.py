"""Recordings storage in the bridge: bit-exact 24-bit stems, crash-safe WAV headers, safe paths."""
import hashlib
import itertools
import json
import os
import struct
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))

from bp_bridge import storage  # noqa: E402
from bp_bridge.storage import (  # noqa: E402
    RecordingsStore,
    StemRecorder,
    StorageError,
    Wav24Writer,
    floats_to_pcm24,
    repair_wav_header,
)


def pcm24_values(data):
    out = []
    for i in range(0, len(data), 3):
        v = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16)
        out.append(v - (1 << 24) if v & 0x800000 else v)
    return out


def wav_sizes(path):
    with open(path, "rb") as f:
        head = f.read(44)
    return struct.unpack("<I", head[4:8])[0], struct.unpack("<I", head[40:44])[0]


def block_values(b, n=512, mod=200):
    """Block `b` of a test signal: k / 2^15 values, so each lands on an exact 24-bit sample."""
    return [((b * n + i) % mod - mod // 2) / 32768.0 for i in range(n)]


def as_pcm(values):
    return [round(x * 32768) * 256 for x in values]


def wait_for(cond, timeout=5.0):
    deadline = time.monotonic() + timeout
    while not cond():
        if time.monotonic() > deadline:
            raise AssertionError("timed out waiting for the stem writer")
        time.sleep(0.005)


PLENTY_OF_SPACE = lambda path: 50 * 1024 ** 3  # noqa: E731


class Pcm24Tests(unittest.TestCase):
    def test_exact_for_24_bit_and_16_bit_sources(self):
        ks = [0, 1, -1, 4194303, 4194304, 4194305, 8388607, -8388608, 1234567, -7654321]
        self.assertEqual(pcm24_values(floats_to_pcm24([k / 8388608.0 for k in ks])), ks)
        k16 = [0, 1, -1, 16384, -16384, 32767, -32768, 12345]
        self.assertEqual(pcm24_values(floats_to_pcm24([k / 32768.0 for k in k16])), [k * 256 for k in k16])

    def test_clamps_overs(self):
        self.assertEqual(pcm24_values(floats_to_pcm24([1.0, 1.5, -1.0, -2.0])), [8388607, 8388607, -8388608, -8388608])

    def test_numpy_and_pure_python_paths_agree(self):
        samples = [((i * 7919) % 65536 - 32768) / 32768.0 for i in range(5000)] + [0.123456789, -0.987654321]
        fast = floats_to_pcm24(samples)
        saved = storage._np
        storage._np = None
        try:
            slow = floats_to_pcm24(samples)
        finally:
            storage._np = saved
        self.assertEqual(fast, slow)


class WavWriterTests(unittest.TestCase):
    def test_header_is_valid_on_disk_while_recording(self):
        with tempfile.TemporaryDirectory() as tmp:
            now = [0.0]
            w = Wav24Writer(Path(tmp) / "a.wav", 48000, sync_seconds=1.0, clock=lambda: now[0])
            w.write([0.25] * 4800)  # before the first refresh: on disk, not yet in the header
            self.assertEqual(wav_sizes(w.path), (36, 0))
            now[0] = 1.5
            w.write([0.25] * 4800)  # refresh: everything so far is in the header and fsynced
            self.assertEqual(wav_sizes(w.path), (36 + 9600 * 3, 9600 * 3))
            w.close()
            self.assertEqual(os.path.getsize(w.path), 44 + 9600 * 3)

    def test_crash_repair_counts_the_data_after_the_last_refresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            now = [0.0]
            w = Wav24Writer(Path(tmp) / "b.wav", 48000, sync_seconds=1.0, clock=lambda: now[0])
            w.write([0.5] * 1000)
            w._f.flush()  # the process dies here: no close, header still says 0 bytes
            self.assertEqual(wav_sizes(w.path)[1], 0)
            self.assertTrue(repair_wav_header(w.path))
            self.assertEqual(wav_sizes(w.path), (36 + 3000, 3000))
            self.assertFalse(repair_wav_header(w.path), "nothing left to repair")
            w._f.close()

    def test_repair_drops_a_partial_frame(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "c.wav"
            p.write_bytes(storage.wav_header(48000, 1, 24, 0) + b"\x01\x02\x03\x04\x05")
            self.assertTrue(repair_wav_header(p))
            self.assertEqual(wav_sizes(p)[1], 3)


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = RecordingsStore(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_root_is_named_bhajanplanner_and_has_recordings(self):
        self.assertEqual(self.store.root.name, "BhajanPlanner")
        self.assertTrue((self.store.root / "Recordings").is_dir())

    def test_paths_cannot_leave_the_root(self):
        for bad in (["..", "x"], ["Recordings", ".."], ["a/b"], ["a\\b"], ["CON"], ["name."], [""], ["x"] * 9):
            with self.assertRaises(StorageError, msg=str(bad)):
                self.store.resolve(bad)
        with self.assertRaises(StorageError):
            self.store.session_dir("2026-11-28", "../x")
        with self.assertRaises(StorageError):
            self.store.remove(["Recordings"], recursive=True)

    def test_file_operations(self):
        d = ["Recordings", "2026-11-28", "s1"]
        self.store.mkdir(d)
        self.assertEqual(self.store.stat(d)["kind"], "directory")
        f = d + ["notes.json"]
        self.store.write(f, 0, b"hello")
        self.store.write(f, 5, b" world")
        self.assertEqual(self.store.read(f, 0, 100), b"hello world")
        self.assertEqual(self.store.read(f, 6, 3), b"wor")
        self.assertEqual(self.store.stat(f)["size"], 11)
        swap = d + ["notes.json.abc.bpswap"]
        self.store.copy(f, swap)
        self.store.write(swap, 0, b"HELLO")
        self.assertEqual([e["name"] for e in self.store.list(d)], ["notes.json"], "swap files are hidden")
        self.store.move(swap, f)
        self.assertEqual(self.store.read(f, 0, 100), b"HELLO world")
        self.store.truncate(f, 5)
        self.assertEqual(self.store.read(f, 0, 100), b"HELLO")
        self.store.remove(f)
        self.assertIsNone(self.store.stat(f)["kind"])
        with self.assertRaises(StorageError):
            self.store.write(["Recordings", "missing", "x.json"], 0, b"x")

    def test_hash_reads_large_files_in_pieces_and_finds_the_wav_data(self):
        d = ["Recordings", "2026-11-28", "h1"]
        self.store.mkdir(d)
        blob = os.urandom(9 << 20) + b"tail"
        (self.store.resolve(d) / "final-master.mp3").write_bytes(blob)
        h = self.store.hash(d + ["final-master.mp3"])
        self.assertEqual(h, {"size": len(blob), "sha256": hashlib.sha256(blob).hexdigest()})
        # A WAV with an extra chunk before "data": only the PCM is fingerprinted.
        pcm = os.urandom((5 << 20) + 3)
        fmt = struct.pack("<4sI4s4sIHHIIHH", b"RIFF", 0, b"WAVE", b"fmt ", 16, 1, 1, 48000, 144000, 3, 24)
        wav = fmt + b"LIST" + struct.pack("<I", 5) + b"abcde\x00" + b"data" + struct.pack("<I", len(pcm)) + pcm
        (self.store.resolve(d) / "x.wav").write_bytes(wav)
        h = self.store.hash(d + ["x.wav"])
        self.assertEqual(h["pcmSha256"], hashlib.sha256(pcm).hexdigest())
        self.assertEqual(h["pcmBytes"], len(pcm))
        with self.assertRaises(StorageError):
            self.store.hash(d + ["missing.wav"])

    def test_onedrive_folders_are_refused(self):
        saved = os.environ.get("OneDrive")
        os.environ["OneDrive"] = self.tmp.name
        try:
            with self.assertRaises(StorageError) as ctx:
                RecordingsStore(os.path.join(self.tmp.name, "Music"))
            self.assertEqual(ctx.exception.code, "cloud")
        finally:
            if saved is None:
                os.environ.pop("OneDrive", None)
            else:
                os.environ["OneDrive"] = saved

    def test_startup_repair_finds_interrupted_stems(self):
        sdir = self.store.session_dir("2026-11-28", "s2", create=True)
        (sdir / storage.STEM_CH1).write_bytes(storage.wav_header(48000, 1, 24, 0) + b"\x00" * 300)
        repaired = self.store.repair_recent_stems()
        self.assertEqual(len(repaired), 1)
        self.assertEqual(wav_sizes(sdir / storage.STEM_CH1)[1], 300)


def missing_drive_root():
    """A path on a drive letter this computer does not have (no drive letters off Windows)."""
    if os.name != "nt":
        return r"Q:\BhajanPlanner"
    for letter in "ZYXWVUTSRQPONMLKJIHG":
        if not os.path.isdir(f"{letter}:\\"):
            return f"{letter}:\\BhajanPlanner"
    raise unittest.SkipTest("every drive letter is in use")


class DefaultFolderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved_env = {k: os.environ.get(k) for k in ("OneDrive", "OneDriveConsumer", "OneDriveCommercial", "BP_RECORDINGS_DIR")}
        for k in self.saved_env:
            os.environ.pop(k, None)

    def tearDown(self):
        for k, v in self.saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def music_default(self):
        music = Path.home() / "Music"
        return (music if music.is_dir() else Path.home()) / "BhajanPlanner"

    def test_the_preferred_drive_is_used_when_present(self):
        want = Path(self.tmp.name) / "BhajanPlanner"
        self.assertEqual(storage.default_root((str(want),)), want)

    def test_a_missing_drive_falls_back_to_music(self):
        self.assertEqual(storage.default_root((missing_drive_root(),)), self.music_default())

    def test_a_cloud_synced_preferred_folder_is_skipped(self):
        os.environ["OneDrive"] = self.tmp.name
        self.assertEqual(storage.default_root((os.path.join(self.tmp.name, "BhajanPlanner"),)), self.music_default())

    def test_a_chosen_folder_wins_over_the_default(self):
        chosen = os.path.join(self.tmp.name, "Chosen")
        self.assertEqual(storage.resolve_root(chosen, {"recordingsDir": "ignored"}), Path(chosen) / "BhajanPlanner")
        os.environ["BP_RECORDINGS_DIR"] = chosen
        self.assertEqual(storage.resolve_root(None, {"recordingsDir": "ignored"}), Path(chosen) / "BhajanPlanner")
        os.environ.pop("BP_RECORDINGS_DIR")
        self.assertEqual(storage.resolve_root(None, {"recordingsDir": chosen}), Path(chosen) / "BhajanPlanner")
        self.assertEqual(storage.resolve_root(None, {}), storage.default_root())

    @unittest.skipUnless(storage.is_fixed_local_drive("E:\\"), "only on the studio laptop (fixed E: drive)")
    def test_studio_laptop_default_is_on_the_e_drive(self):
        self.assertEqual(storage.default_root(), Path(r"E:\BhajanPlanner"))


class StemRecorderTests(unittest.TestCase):
    def test_records_both_buses_exactly_with_equal_length(self):
        with tempfile.TemporaryDirectory() as tmp:
            rec = StemRecorder(sync_seconds=0.05)
            rec.start(Path(tmp) / "sess", "2026-11-28", "s3", 48000, {"deviceName": "Test", "bitExact": True})
            sent1, sent2 = [], []
            for b in range(50):
                ch1 = [((b * 512 + i) % 200 - 100) / 32768.0 for i in range(512)]
                ch2 = None if b % 10 == 0 else [((b * 512 + i) % 77 - 38) / 32768.0 for i in range(512)]
                rec.feed(ch1, ch2, 512)
                sent1.extend(round(x * 32768) * 256 for x in ch1)
                sent2.extend([0] * 512 if ch2 is None else [round(x * 32768) * 256 for x in ch2])
            summary = rec.stop()
            self.assertEqual(summary["state"], "stopped")
            self.assertEqual(summary["frames"], 50 * 512)
            self.assertEqual(summary["droppedFrames"], 0)
            d1 = (Path(tmp) / "sess" / storage.STEM_CH1).read_bytes()
            d2 = (Path(tmp) / "sess" / storage.STEM_CH2).read_bytes()
            self.assertEqual(wav_sizes(Path(tmp) / "sess" / storage.STEM_CH1)[1], len(d1) - 44)
            self.assertEqual(pcm24_values(d1[44:]), sent1)
            self.assertEqual(pcm24_values(d2[44:]), sent2)
            manifest = json.loads((Path(tmp) / "sess" / storage.RECORDING_MANIFEST).read_text())
            self.assertTrue(manifest["final"])
            self.assertTrue(manifest["bitExact"])
            self.assertEqual(manifest["frames"], 50 * 512)
            # The fingerprint taken while writing equals the PCM actually on disk (Phase 8 stem check).
            self.assertEqual(manifest["pcmSha256"]["ch1"], hashlib.sha256(d1[44:]).hexdigest())
            self.assertEqual(manifest["pcmSha256"]["ch2"], hashlib.sha256(d2[44:]).hexdigest())
            self.assertEqual([f["pcmSha256"] for f in summary["files"]], [manifest["pcmSha256"]["ch1"], manifest["pcmSha256"]["ch2"]])
            store = RecordingsStore(tmp)
            sess = store.session_dir("2026-11-28", "s3", create=True)
            (sess / storage.STEM_CH1).write_bytes(d1)
            h = store.hash(["Recordings", "2026-11-28", "s3", storage.STEM_CH1])
            self.assertEqual(h["pcmSha256"], manifest["pcmSha256"]["ch1"])
            self.assertEqual(h["sha256"], hashlib.sha256(d1).hexdigest())
            self.assertEqual((h["size"], h["pcmBytes"]), (len(d1), len(d1) - 44))
            damaged = bytearray(d1)
            damaged[5000] ^= 1
            (sess / storage.STEM_CH1).write_bytes(bytes(damaged))
            self.assertNotEqual(store.hash(["Recordings", "2026-11-28", "s3", storage.STEM_CH1])["pcmSha256"], manifest["pcmSha256"]["ch1"])

    def test_second_start_while_recording_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            rec = StemRecorder()
            rec.start(Path(tmp) / "a", "2026-11-28", "a", 48000)
            with self.assertRaises(StorageError):
                rec.start(Path(tmp) / "b", "2026-11-28", "b", 48000)
            rec.stop()
            self.assertEqual(rec.state, "idle")


class RecorderTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name) / "sess"
        self.exp1, self.exp2 = [], []

    def tearDown(self):
        self.tmp.cleanup()

    def feed(self, rec, b, kept=True):
        """Feeds block `b`; `kept` False: the stems must hold silence in its place."""
        ch1, ch2 = block_values(b), block_values(b, mod=77)
        rec.feed(ch1, ch2, 512)
        self.exp1.extend(as_pcm(ch1) if kept else [0] * 512)
        self.exp2.extend(as_pcm(ch2) if kept else [0] * 512)

    def assert_stems(self, d=None, ch1=storage.STEM_CH1, ch2=storage.STEM_CH2):
        """Both stems are valid WAVs (header = file) and hold exactly the expected samples."""
        d = d or self.dir
        for name, want in ((ch1, self.exp1), (ch2, self.exp2)):
            data = (d / name).read_bytes()
            self.assertEqual(wav_sizes(d / name), (36 + len(data) - 44, len(data) - 44), name)
            self.assertEqual(pcm24_values(data[44:]), want, name)

    def gate_writes(self, rec):
        """Holds the writer inside its next write until `gate` is set: the disk is slow."""
        gate, entered = threading.Event(), threading.Event()
        gate.set()
        w1 = rec._w1
        real = w1.write_bytes

        def slow(data):
            entered.set()
            gate.wait(10)
            return real(data)

        w1.write_bytes = slow
        return gate, entered


class TakeSafetyTests(RecorderTestCase):
    def test_a_second_take_into_the_same_folder_is_refused(self):
        rec = StemRecorder(sync_seconds=0.05, free_space=PLENTY_OF_SPACE)
        rec.start(self.dir, "2026-11-28", "take1", 48000)
        for b in range(5):
            self.feed(rec, b)
        rec.stop()
        before = {p.name: p.read_bytes() for p in self.dir.iterdir()}
        for _ in range(2):
            with self.assertRaises(StorageError) as ctx:
                rec.start(self.dir, "2026-11-28", "take1", 48000)
            self.assertEqual(ctx.exception.code, "exists")
        self.assertEqual({p.name: p.read_bytes() for p in self.dir.iterdir()}, before, "the first take is untouched")
        self.assertEqual(rec.state, "idle")
        self.assert_stems()

    def test_a_folder_holding_only_a_manifest_is_refused_too(self):
        self.dir.mkdir()
        (self.dir / storage.RECORDING_MANIFEST).write_text("{}")
        with self.assertRaises(StorageError) as ctx:
            StemRecorder().start(self.dir, "2026-11-28", "m", 48000)
        self.assertEqual(ctx.exception.code, "exists")
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), [storage.RECORDING_MANIFEST])

    def test_the_wav_writer_never_replaces_a_file(self):
        p = Path(self.tmp.name) / "x.wav"
        p.write_bytes(b"precious")
        with self.assertRaises(FileExistsError):
            Wav24Writer(p, 48000)
        self.assertEqual(p.read_bytes(), b"precious")

    def test_a_start_that_captured_nothing_is_removed_completely(self):
        rec = StemRecorder(free_space=PLENTY_OF_SPACE)
        rec.start(self.dir, "2026-11-28", "empty", 48000)
        rec.stop()
        self.assertTrue(rec.discard_if_empty())
        self.assertFalse(self.dir.exists(), "the folder this start made is gone")
        # A folder that existed before keeps everything that was not this start's.
        self.dir.mkdir()
        (self.dir / "notes.txt").write_text("keep me")
        rec.start(self.dir, "2026-11-28", "empty", 48000)
        rec.stop()
        self.assertTrue(rec.discard_if_empty())
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ["notes.txt"])
        # A take with audio is never discarded.
        rec.start(self.dir, "2026-11-28", "empty", 48000)
        self.feed(rec, 0)
        rec.stop()
        self.assertFalse(rec.discard_if_empty())
        self.assert_stems()


class SegmentTests(RecorderTestCase):
    def test_long_recordings_continue_in_numbered_segments(self):
        rec = StemRecorder(sync_seconds=0.05, free_space=PLENTY_OF_SPACE, max_segment_bytes=3 * 1024)
        rec.start(self.dir, "2026-11-28", "long", 48000)
        for b in range(10):
            self.feed(rec, b)
        summary = rec.stop()
        self.assertEqual(summary["frames"], 5120)
        self.assertEqual(summary["segment"], 5)
        names1 = [storage.segment_name(storage.STEM_CH1, k) for k in range(1, 6)]
        names2 = [storage.segment_name(storage.STEM_CH2, k) for k in range(1, 6)]
        self.assertEqual(names1[1], "Ch1_Vocals_DRY.part2.wav")
        self.assertEqual([f["name"] for f in summary["files"]], [n for pair in zip(names1, names2) for n in pair])
        got1, got2 = [], []
        for n1, n2 in zip(names1, names2):
            for name, got in ((n1, got1), (n2, got2)):
                data = (self.dir / name).read_bytes()
                self.assertEqual(wav_sizes(self.dir / name), (36 + 3072, 3072), name)
                got.extend(pcm24_values(data[44:]))
        self.assertEqual(got1, self.exp1, "the segments joined are the whole take")
        self.assertEqual(got2, self.exp2)
        manifest = json.loads((self.dir / storage.RECORDING_MANIFEST).read_text())
        self.assertEqual([s["ch1"] for s in manifest["segments"]], names1)
        self.assertEqual([s["frames"] for s in manifest["segments"]], [1024] * 5)
        for s in manifest["segments"]:
            for ch in ("ch1", "ch2"):
                self.assertEqual(s["pcmSha256"][ch], hashlib.sha256((self.dir / s[ch]).read_bytes()[44:]).hexdigest())

    def test_a_segment_that_cannot_be_created_keeps_the_stems_aligned(self):
        rec = StemRecorder(sync_seconds=0.05, free_space=PLENTY_OF_SPACE, max_segment_bytes=3 * 1024)
        rec.start(self.dir, "2026-11-28", "seg", 48000)
        real_open = rec._open
        fails = [1]

        def open_once_failing(stem, rate, segment):
            if stem == storage.STEM_CH2 and segment == 2 and fails[0]:
                fails[0] -= 1
                raise OSError(28, "No space left on device")
            return real_open(stem, rate, segment)

        rec._open = open_once_failing
        for b in range(2):
            self.feed(rec, b)
        self.feed(rec, 2, kept=False)  # the roll-over to part 2 fails: this block becomes silence
        for b in range(3, 6):
            self.feed(rec, b)
        summary = rec.stop()
        self.assertEqual(summary["frames"], 6 * 512)
        self.assertEqual(summary["writeErrors"], 1)
        self.assertEqual(summary["segment"], 3)
        stems = [storage.segment_name(s, k) for k in range(1, 4) for s in (storage.STEM_CH1, storage.STEM_CH2)]
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), sorted(stems + [storage.RECORDING_MANIFEST]))
        got1, got2 = [], []
        for k in range(1, 4):
            got1.extend(pcm24_values((self.dir / storage.segment_name(storage.STEM_CH1, k)).read_bytes()[44:]))
            got2.extend(pcm24_values((self.dir / storage.segment_name(storage.STEM_CH2, k)).read_bytes()[44:]))
        self.assertEqual(got1, self.exp1)
        self.assertEqual(got2, self.exp2)
        self.assertEqual(summary["gaps"], [{"atFrame": 1024, "frames": 512, "reason": "a write failed"}])


class WriteFailureTests(RecorderTestCase):
    def test_a_failed_write_keeps_ch1_and_ch2_aligned_and_leaves_silence_in_its_place(self):
        rec = StemRecorder(sync_seconds=0.05, free_space=PLENTY_OF_SPACE)
        rec.start(self.dir, "2026-11-28", "err", 48000)
        w2 = rec._w2
        real = w2.write_bytes
        calls = [0]

        def flaky(data):  # CH2's 3rd and 4th writes fail (the disk was full for a moment)
            calls[0] += 1
            if calls[0] in (3, 4):
                raise OSError(28, "No space left on device")
            return real(data)

        w2.write_bytes = flaky
        for b in range(10):
            self.feed(rec, b, kept=b not in (2, 3))
        summary = rec.stop()
        self.assertEqual(summary["frames"], 10 * 512, "the stems keep real time")
        self.assertEqual(summary["writeErrors"], 2)
        self.assertIn("No space", summary["lastError"])
        self.assertEqual(summary["gaps"], [{"atFrame": 1024, "frames": 1024, "reason": "a write failed"}])
        self.assert_stems()  # CH1's half-written blocks were taken back: both stems match sample for sample
        manifest = json.loads((self.dir / storage.RECORDING_MANIFEST).read_text())
        self.assertEqual(manifest["gaps"], summary["gaps"])
        self.assertEqual(manifest["writeErrors"], 2)

    def test_audio_the_disk_could_not_keep_up_with_becomes_silence_in_its_place(self):
        rec = StemRecorder(sync_seconds=0.05, free_space=PLENTY_OF_SPACE, queue_blocks=2)
        rec.start(self.dir, "2026-11-28", "slow", 48000)
        gate, entered = self.gate_writes(rec)
        gate.clear()
        self.feed(rec, 0)  # the writer takes it and waits at the gate
        self.assertTrue(entered.wait(5))
        self.feed(rec, 1)
        self.feed(rec, 2)  # the queue (2 blocks) is full
        self.feed(rec, 3, kept=False)
        self.feed(rec, 4, kept=False)  # no room: dropped
        gate.set()
        wait_for(lambda: rec.frames == 3 * 512 and rec._q.qsize() == 0)
        self.feed(rec, 5)  # lands after 1024 frames of silence, where it was captured
        wait_for(lambda: rec.frames == 6 * 512)
        gate.clear()
        entered.clear()
        self.feed(rec, 6)
        self.assertTrue(entered.wait(5))
        self.feed(rec, 7)
        self.feed(rec, 8)
        self.feed(rec, 9, kept=False)  # dropped right before the stop
        gate.set()
        summary = rec.stop()
        self.assertEqual(summary["frames"], 10 * 512)
        self.assertEqual(summary["capturedFrames"], 10 * 512)
        self.assertEqual(summary["droppedFrames"], 3 * 512)
        self.assertEqual(
            summary["gaps"],
            [
                {"atFrame": 1536, "frames": 1024, "reason": "the disk could not keep up"},
                {"atFrame": 4608, "frames": 512, "reason": "the disk could not keep up"},
            ],
        )
        self.assert_stems()

    def test_the_recording_stops_by_itself_before_the_disk_is_full(self):
        free = [10 * 1024 ** 3]
        ticks = itertools.count(0, 10)  # every block is a new free-space check
        finished = []
        rec = StemRecorder(sync_seconds=0.05, free_space=lambda p: free[0], clock=lambda: next(ticks), on_finish=finished.append)
        rec.start(self.dir, "2026-11-28", "full", 48000)
        for b in range(3):
            self.feed(rec, b)
        wait_for(lambda: rec.frames == 3 * 512)
        self.assertFalse(rec.status()["lowSpace"])
        free[0] = 1024 ** 3  # 1 GB: a warning, the recording goes on
        self.feed(rec, 3)
        wait_for(lambda: rec.frames == 4 * 512)
        st = rec.status()
        self.assertEqual((st["state"], st["lowSpace"], st["freeBytes"]), ("recording", True, 1024 ** 3))
        free[0] = 100 * 1024 ** 2  # 100 MB: stop, and close both stems as valid WAVs
        rec.feed(block_values(4), block_values(4, mod=77), 512)
        wait_for(lambda: rec.state == "idle")
        self.assertEqual(len(finished), 1, "the bridge is told")
        s = finished[0]
        self.assertEqual((s["state"], s["stopReason"], s["frames"], s["unwrittenFrames"]), ("stopped", "disk_full", 2048, 512))
        self.assert_stems()
        manifest = json.loads((self.dir / storage.RECORDING_MANIFEST).read_text())
        self.assertTrue(manifest["final"])
        self.assertEqual(manifest["stopReason"], "disk_full")
        self.assertEqual(rec.stop()["sessionUid"], "full", "the studio's stop gets this take's summary")
        rec.feed(block_values(5), block_values(5), 512)
        self.assertEqual(rec.frames, 2048, "nothing is written after the stop")

    def test_stop_during_a_stop_by_itself_waits_for_that_take(self):
        free = [10 * 1024 ** 3]
        rec = StemRecorder(sync_seconds=0.05, free_space=lambda p: free[0], clock=itertools.count(0, 10).__next__)
        rec.start(Path(self.tmp.name) / "a", "2026-11-28", "a", 48000)
        self.assertEqual(rec.stop()["sessionUid"], "a")
        rec.start(self.dir, "2026-11-28", "b", 48000)
        closing, release = threading.Event(), threading.Event()
        w1 = rec._w1
        real_close = w1.close

        def slow_close():
            closing.set()
            release.wait(10)
            real_close()

        w1.close = slow_close
        free[0] = 1024 ** 2
        rec.feed(block_values(0), block_values(0), 512)  # the disk is nearly full: the writer stops the take
        self.assertTrue(closing.wait(5))
        result = []
        stopper = threading.Thread(target=lambda: result.append(rec.stop(timeout=5)))
        stopper.start()
        time.sleep(0.2)
        self.assertTrue(stopper.is_alive(), "stop() waits while the stems are being closed")
        release.set()
        stopper.join(10)
        self.assertEqual((result[0]["sessionUid"], result[0]["stopReason"]), ("b", "disk_full"))

    def test_a_writer_failure_still_closes_both_stems(self):
        rec = StemRecorder(sync_seconds=0.05, free_space=PLENTY_OF_SPACE)
        rec.start(self.dir, "2026-11-28", "bug", 48000)
        self.feed(rec, 0)
        wait_for(lambda: rec.frames == 512)

        def boom(item):
            raise RuntimeError("boom")

        rec._write_item = boom
        rec.feed(block_values(1), block_values(1), 512)
        wait_for(lambda: rec.state == "idle")
        s = rec.last_summary
        self.assertEqual(s["stopReason"], "error")
        self.assertIn("boom", s["lastError"])
        self.assert_stems()
        self.assertTrue(json.loads((self.dir / storage.RECORDING_MANIFEST).read_text())["final"])


class RepairTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def test_repair_leaves_files_it_cannot_fix_alone(self):
        p = Path(self.tmp.name) / "big.wav"
        p.write_bytes(storage.wav_header(48000, 1, 24, 0) + b"\x00" * 30)
        with mock.patch.object(storage.os.path, "getsize", return_value=5 * 1024 ** 3):
            self.assertFalse(repair_wav_header(p), "past 4 GiB the sizes cannot be written")
        self.assertEqual(wav_sizes(p), (36, 0))
        short = Path(self.tmp.name) / "short.wav"
        short.write_bytes(b"RIFF")
        self.assertFalse(repair_wav_header(short))
        self.assertFalse(repair_wav_header(Path(self.tmp.name) / "missing.wav"))

    def test_startup_repair_covers_segments_and_skips_takes_that_were_closed(self):
        store = RecordingsStore(self.tmp.name)
        crashed = store.session_dir("2026-11-28", "crashed", create=True)
        (crashed / storage.segment_name(storage.STEM_CH1, 2)).write_bytes(storage.wav_header(48000, 1, 24, 0) + b"\x00" * 300)
        closed = store.session_dir("2026-11-28", "closed", create=True)
        (closed / storage.STEM_CH1).write_bytes(storage.wav_header(48000, 1, 24, 0) + b"\x00" * 300)
        (closed / storage.RECORDING_MANIFEST).write_text(json.dumps({"final": True}))
        repaired = store.repair_recent_stems()
        self.assertEqual([Path(p).name for p in repaired], ["Ch1_Vocals_DRY.part2.wav"])
        self.assertEqual(wav_sizes(closed / storage.STEM_CH1), (36, 0), "a closed take is never rewritten")


class TrashAndSwapTests(unittest.TestCase):
    """P1.2: "Delete" moves a session to Deleted/; P1.7: crash recovery adopts a part left as a swap file."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = RecordingsStore(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_trash_moves_the_session_and_never_replaces_one_already_there(self):
        sdir = self.store.session_dir("2026-11-28", "s1", create=True)
        (sdir / storage.STEM_CH1).write_bytes(b"x" * 100)
        res = self.store.trash(["Recordings", "2026-11-28", "s1"])
        self.assertEqual(res["path"], ["Deleted", "2026-11-28", "s1"])
        self.assertFalse(sdir.exists())
        self.assertEqual((self.store.root / "Deleted" / "2026-11-28" / "s1" / storage.STEM_CH1).read_bytes(), b"x" * 100)
        self.assertFalse((self.store.root / "Recordings" / "2026-11-28").exists(), "the empty date folder goes too")
        again = self.store.session_dir("2026-11-28", "s1", create=True)
        (again / "notes.txt").write_text("second")
        self.assertEqual(self.store.trash(["Recordings", "2026-11-28", "s1"])["path"][2], "s1_2")
        self.assertEqual((self.store.root / "Deleted" / "2026-11-28" / "s1" / storage.STEM_CH1).read_bytes(), b"x" * 100)

    def test_trash_refuses_the_session_being_recorded_and_anything_but_a_session(self):
        sdir = self.store.session_dir("2026-11-28", "live", create=True)
        with self.assertRaises(StorageError) as ctx:
            self.store.trash(["Recordings", "2026-11-28", "live"], busy_dir=sdir)
        self.assertEqual(ctx.exception.code, "busy")
        self.assertTrue(sdir.exists())
        for bad in (["Recordings", "2026-11-28"], ["Deleted", "2026-11-28", "live"], ["Recordings", "..", "live"], ["Recordings", "2026-11-28", "live", "x"]):
            with self.assertRaises(StorageError):
                self.store.trash(bad)
        self.assertTrue(sdir.exists())

    def test_a_part_left_as_a_swap_file_by_a_crash_is_adopted(self):
        sdir = self.store.session_dir("2026-11-28", "crash", create=True)
        parts = sdir / "Ch1_Vocals_DRY.wav.parts"
        parts.mkdir()
        (parts / "000001.part").write_bytes(b"a" * 50)
        (parts / "000002.part.k3j4h5g6f7.bpswap").write_bytes(b"b" * 40)  # the page died before its rename
        (parts / "000001.part.zzzzzzzzzz.bpswap").write_bytes(b"c" * 10)  # a leftover: the part is complete
        res = self.store.adopt_swaps(["Recordings", "2026-11-28", "crash", "Ch1_Vocals_DRY.wav.parts"])
        self.assertEqual(res["adopted"], ["000002.part"])
        self.assertEqual((parts / "000002.part").read_bytes(), b"b" * 40)
        self.assertEqual((parts / "000001.part").read_bytes(), b"a" * 50, "a committed part is never replaced")
        with self.assertRaises(StorageError):
            self.store.adopt_swaps(["Recordings", "2026-11-28", "crash"])  # only .parts folders


class LocalFolderTests(unittest.TestCase):
    """P1.8: raw stems stay on this laptop's own disk."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        keys = ("OneDrive", "OneDriveConsumer", "OneDriveCommercial", "APPDATA", "LOCALAPPDATA")
        self.saved_env = {k: os.environ.get(k) for k in keys}
        for k in keys[:3]:
            os.environ.pop(k, None)
        os.environ["APPDATA"] = os.path.join(self.tmp.name, "AppData", "Roaming")
        os.environ["LOCALAPPDATA"] = os.path.join(self.tmp.name, "AppData", "Local")

    def tearDown(self):
        for k, v in self.saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def test_network_folders_are_refused(self):
        for p in (r"\\nas\music\BhajanPlanner", "//nas/music/BhajanPlanner"):
            self.assertEqual(storage.local_folder_problem(p)[1], "network", p)
        with self.assertRaises(StorageError) as ctx:
            RecordingsStore(r"\\nas\music")
        self.assertEqual(ctx.exception.code, "network")

    def test_cloud_synced_folders_are_refused(self):
        os.environ["OneDrive"] = os.path.join(self.tmp.name, "OneDrive")
        self.assertEqual(storage.local_folder_problem(os.path.join(self.tmp.name, "OneDrive", "Music"))[1], "cloud")
        dropbox = Path(self.tmp.name) / "Dropbox (Personal)"
        info = Path(os.environ["APPDATA"]) / "Dropbox" / "info.json"
        info.parent.mkdir(parents=True)
        info.write_text(json.dumps({"personal": {"path": str(dropbox), "host": 1}}))
        self.assertEqual(storage.local_folder_problem(dropbox / "BhajanPlanner")[1], "cloud")
        for name in ("Google Drive", "iCloudDrive", "Box"):
            self.assertEqual(storage.local_folder_problem(Path.home() / name / "BhajanPlanner")[1], "cloud", name)

    def test_a_folder_on_this_computers_disk_is_accepted(self):
        self.assertIsNone(storage.local_folder_problem(Path(self.tmp.name) / "BhajanPlanner"))

    def test_volume_labels_of_cloud_drives_match_whole_words(self):
        for label, cloud in (("Google Drive", True), ("GoogleDrive", True), ("Box", True), ("Xbox Games", False), ("Personal", False)):
            self.assertEqual(bool(storage.SYNC_VOLUME_LABEL.search(label)), cloud, label)

    @unittest.skipUnless(os.name == "nt", "drive types and volume labels are Windows only")
    def test_a_cloud_services_virtual_drive_is_not_local(self):
        here = Path(self.tmp.name) / "BhajanPlanner"
        with mock.patch.object(storage, "_volume_info", return_value=("Google Drive", "FAT32")):
            self.assertFalse(storage.is_fixed_local_drive(self.tmp.name))
            self.assertEqual(storage.local_folder_problem(here)[1], "not_local")
        with mock.patch.object(storage, "_volume_info", return_value=("Xbox Games", "NTFS")):
            self.assertTrue(storage.is_fixed_local_drive(self.tmp.name))
            self.assertIsNone(storage.local_folder_problem(here))


if __name__ == "__main__":
    unittest.main()
