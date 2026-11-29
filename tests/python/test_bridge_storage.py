"""Recordings storage in the bridge: bit-exact 24-bit stems, crash-safe WAV headers, safe paths."""
import hashlib
import json
import os
import struct
import sys
import tempfile
import unittest
from pathlib import Path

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


if __name__ == "__main__":
    unittest.main()
