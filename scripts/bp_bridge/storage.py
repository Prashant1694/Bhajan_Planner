r"""Local recordings storage for the studio (documented in docs/bridge-protocol.md, "Storage").

- One visible folder on the laptop holds every session: E:\BhajanPlanner\Recordings\<date>\<uid>\ on the
  studio laptop (Music/BhajanPlanner on a computer without a fixed E: drive, or a folder the user chooses). It is never inside OneDrive or another cloud-synced folder: raw
  stems stay on this laptop only.
- Stems are written here by the bridge itself, straight from the capture callback (after CH1/CH2
  routing), so they are bit-exact copies of what the interface delivered: no browser, no resampling.
- The WAV files stay valid while they grow: sizes are rewritten and the file is flushed to disk every
  second, so a crash or power cut loses at most about one second.
- The browser studio reads and writes the rest of the session (project files, live stream copy, final
  master) through the bridge with the file operations below. No path can leave the root folder.
"""
import hashlib
import json
import math
import os
import queue
import re
import shutil
import struct
import threading
import time
import uuid
from pathlib import Path

try:  # numpy makes the 24-bit conversion vectorised; the pure-Python path gives identical bytes
    import numpy as _np
except Exception:  # pragma: no cover
    _np = None

ROOT_NAME = "BhajanPlanner"
RECORDINGS_DIR = "Recordings"
STEM_CH1 = "Ch1_Vocals_DRY.wav"
STEM_CH2 = "Ch2_Instruments_DRY.wav"
RECORDING_MANIFEST = "bridge-recording.json"
SWAP_SUFFIX = ".bpswap"  # in-progress browser writes, committed by an atomic rename on close
DELETED_DIR = "Deleted"  # sessions "deleted" in the studio are moved here, never erased
PARTS_SUFFIX = ".parts"  # the browser's crash-safe stem segments: <stem>.parts/000001.part, ...
PART_SWAP_NAME = re.compile(r"^(\d{6}\.part)\.[0-9a-z]{1,16}\.bpswap$")
MAX_READ_BYTES = 8 * 1024 * 1024
MAX_PATH_DEPTH = 8
# Two 24-bit 48 kHz stems take about 1 GB an hour (a 2-hour session with its stream copy ~2.1 GB).
MIN_FREE_BYTES_TO_RECORD = 3 * 1024 * 1024 * 1024  # to start a recording
LOW_FREE_WARNING_BYTES = 4 * 1024 * 1024 * 1024  # "low space" in the studio before starting
RECORDING_WARN_FREE_BYTES = 2 * 1024 * 1024 * 1024  # warning while recording
RECORDING_STOP_FREE_BYTES = 256 * 1024 * 1024  # stop cleanly: the stems stay valid WAVs
FREE_SPACE_POLL_SECONDS = 5.0
# A WAV's sizes are 32-bit: past 4 GiB of data (about 8.3 hours of one 48 kHz stem) the header cannot
# describe the file. Each stem continues in a numbered segment well before that.
WAV_MAX_DATA_BYTES = 4_000_000_000 - (4_000_000_000 % 3)

SAFE_SEGMENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.()\-]{0,127}$")
WINDOWS_RESERVED = re.compile(r"^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$", re.IGNORECASE)
# Names a page may never create or use in the recordings folder (audit P2.9): plugins (a VST3 bundle is
# a folder named *.vst3) and programs, so nothing written here can become code this laptop runs.
BLOCKED_SUFFIXES = (
    ".vst3", ".vst", ".clap", ".aaxplugin", ".component", ".bundle", ".dll", ".so", ".dylib", ".sys",
    ".exe", ".com", ".scr", ".pif", ".msi", ".msp", ".bat", ".cmd", ".ps1", ".vbs", ".vbe", ".js", ".jse",
    ".wsf", ".wsh", ".hta", ".cpl", ".lnk", ".url", ".jar", ".py", ".pyw", ".app",
)
# And the files a page writes are only the kinds the studio makes (audio, its JSON and CSV files, the
# crash-safe ".part" segments), or the swap file of one of them: anything else is refused, so the list
# of blocked names above cannot miss a kind Windows would run or open (audit P2.9 review).
WRITABLE_FILE_SUFFIXES = (".wav", ".mp3", ".flac", ".m4a", ".aac", ".opus", ".ogg", ".json", ".csv", ".txt", ".part")
SWAP_OF = re.compile(r"^(.+)\.[0-9a-z]{1,16}\.bpswap$")
# Browser writes: no file larger than this, no write past the end (no holes), and never so much that the
# recordings drive is left with less than MIN_FREE_AFTER_WRITE.
MAX_FILE_BYTES = 16 * 1024 * 1024 * 1024
MIN_FREE_AFTER_WRITE = 1024 * 1024 * 1024
SAFE_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
SAFE_UID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.\-]{0,95}$")


class StorageError(Exception):
    """A request the store refuses (bad path, missing file, outside the root, ...)."""

    def __init__(self, message, code="invalid"):
        super().__init__(message)
        self.code = code


def _byte_count(value, what):
    """A whole, non-negative number of bytes from a request, or StorageError."""
    if isinstance(value, bool):
        raise StorageError(f"Invalid {what}.")
    try:
        n = int(value or 0)
    except (TypeError, ValueError, OverflowError):
        raise StorageError(f"Invalid {what}.") from None
    if n < 0:
        raise StorageError(f"Invalid {what}.")
    return n


# ---------------------------------------------------------------------------------------------------
# Configuration and the root folder
# ---------------------------------------------------------------------------------------------------
def config_path():
    base = os.environ.get("APPDATA") or os.path.join(str(Path.home()), ".config")
    return Path(base) / ROOT_NAME / "bridge-config.json"


def load_config(path=None):
    p = Path(path) if path else config_path()
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_config(cfg, path=None):
    p = Path(path) if path else config_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    os.replace(tmp, p)


SYNC_FOLDER_NAMES = ("OneDrive", "Dropbox", "Google Drive", "My Drive", "iCloudDrive", "iCloud Drive", "Box", "Box Sync")
# Volume labels of cloud services' virtual drives, as whole words ("Xbox Games" is a local disk).
SYNC_VOLUME_LABEL = re.compile(r"\b(onedrive|dropbox|google ?drive|icloud|box)\b", re.IGNORECASE)


def cloud_sync_roots():
    """Folders that sync to the cloud. Raw recordings must never live under them: OneDrive (its
    environment variables), Dropbox (the folders its info.json lists) and the usual folders of Google
    Drive, iCloud Drive and Box in the user's home."""
    roots = []
    for key in ("OneDrive", "OneDriveConsumer", "OneDriveCommercial"):
        val = os.environ.get(key)
        if val:
            roots.append(val)
    for base in (os.environ.get("APPDATA"), os.environ.get("LOCALAPPDATA")):
        if not base:
            continue
        try:
            info = json.loads((Path(base) / "Dropbox" / "info.json").read_text(encoding="utf-8"))
            for account in info.values() if isinstance(info, dict) else []:
                if isinstance(account, dict) and account.get("path"):
                    roots.append(str(account["path"]))
        except Exception:
            pass
    home = Path.home()
    roots.extend(str(home / name) for name in SYNC_FOLDER_NAMES)
    return [os.path.normcase(os.path.realpath(r)) for r in roots]


def is_cloud_synced(path):
    real = os.path.normcase(os.path.realpath(str(path)))
    return any(real == r or real.startswith(r + os.sep) for r in cloud_sync_roots())


# The studio laptop keeps every session on its E: drive (labelled "Personal"): C: is the small system
# drive. This is the folder used when none was chosen (--recordings-dir, BP_RECORDINGS_DIR or a folder
# picked from the studio). A computer without a fixed local E: drive uses Music/BhajanPlanner instead.
PREFERRED_DEFAULT_ROOTS = (r"E:\BhajanPlanner",)

DRIVE_FIXED = 3  # GetDriveTypeW: a local disk (not removable, network, optical or RAM disk)


def is_network_path(path):
    s = str(path)
    return s.startswith("\\\\") or s.startswith("//")


def _volume_info(anchor):
    """(label, file system) of a Windows volume, or ("", "") when unknown."""
    try:
        import ctypes

        label = ctypes.create_unicode_buffer(261)
        fs = ctypes.create_unicode_buffer(261)
        ok = ctypes.windll.kernel32.GetVolumeInformationW(
            ctypes.c_wchar_p(anchor), label, 261, None, None, None, fs, 261
        )
        return (label.value, fs.value) if ok else ("", "")
    except Exception:
        return ("", "")


def is_fixed_local_drive(path):
    """True when `path` lies on a fixed local disk that is present right now: not a network share, a
    USB stick, an optical or RAM disk, nor a cloud service's virtual drive (Google Drive, Box, ...)."""
    if is_network_path(path):
        return False
    anchor = Path(str(path)).anchor
    if not anchor or not os.path.isdir(anchor):
        return False
    if os.name != "nt":
        return True
    try:
        import ctypes

        if ctypes.windll.kernel32.GetDriveTypeW(ctypes.c_wchar_p(anchor)) != DRIVE_FIXED:
            return False
    except Exception:
        return False
    label, fs = _volume_info(anchor)
    if fs and fs.upper() not in ("NTFS", "REFS", "EXFAT", "FAT32", "FAT"):
        return False
    return not SYNC_VOLUME_LABEL.search(label or "")


def local_folder_problem(path):
    """Why `path` cannot hold raw recordings (message, code), or None. Your rule: raw stems stay on this
    laptop's own disk, never on a network, a removable drive or a cloud-synced folder."""
    if is_network_path(path):
        return ("That is a network folder. Raw recordings must stay on this laptop: choose a folder on its own disk.", "network")
    if is_cloud_synced(path):
        return (
            "That folder syncs to the cloud (OneDrive, Dropbox, Google Drive, iCloud or Box). Raw recordings must "
            "stay on this laptop: choose a local folder.",
            "cloud",
        )
    # (Off Windows this only asks for an absolute path on a disk that is there.)
    if not is_fixed_local_drive(path):
        return (
            "That drive is not one of this laptop's own disks (a USB stick, a network or a cloud drive). Choose a "
            "folder on the laptop's disk.",
            "not_local",
        )
    return None


def default_root(preferred=PREFERRED_DEFAULT_ROOTS):
    for raw in preferred:
        p = Path(raw)
        if local_folder_problem(p) is None:
            return p
    music = Path.home() / "Music"
    base = music if music.is_dir() and not is_cloud_synced(music) else Path.home()
    return base / ROOT_NAME


def normalize_root(raw):
    p = Path(str(raw)).expanduser()
    return p if p.name.lower() == ROOT_NAME.lower() else p / ROOT_NAME


def resolve_root(cli_dir=None, cfg=None):
    raw = cli_dir or os.environ.get("BP_RECORDINGS_DIR") or (cfg or {}).get("recordingsDir")
    return normalize_root(raw) if raw else default_root()


# ---------------------------------------------------------------------------------------------------
# WAV helpers (same 44-byte PCM layout the studio writes and reads)
# ---------------------------------------------------------------------------------------------------
def wav_header(sample_rate, channels, bits, data_bytes, is_float=False):
    block = channels * (bits // 8)
    return struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_bytes,
        b"WAVE",
        b"fmt ",
        16,
        3 if is_float else 1,
        channels,
        sample_rate,
        sample_rate * block,
        block,
        bits,
        b"data",
        data_bytes,
    )


def floats_to_pcm24(samples):
    """k / 2^23 (or k / 2^15 from a 16-bit interface) -> exactly k: one 2^23 scale, round half up,
    clamped. Identical to LiveStreamWavUtils.floatToPcmBytes(…, 24) in the browser."""
    n = len(samples)
    if n == 0:
        return b""
    if _np is not None:
        v = _np.floor(_np.asarray(samples, dtype=_np.float64) * 8388608.0 + 0.5)
        _np.clip(v, -8388608.0, 8388607.0, out=v)
        return v.astype("<i4").view(_np.uint8).reshape(-1, 4)[:, :3].tobytes()
    out = bytearray(3 * n)
    j = 0
    for x in samples:
        k = math.floor(x * 8388608.0 + 0.5)
        if k > 8388607:
            k = 8388607
        elif k < -8388608:
            k = -8388608
        k &= 0xFFFFFF
        out[j] = k & 0xFF
        out[j + 1] = (k >> 8) & 0xFF
        out[j + 2] = (k >> 16) & 0xFF
        j += 3
    return bytes(out)


def repair_wav_header(path):
    """After a crash the data written since the last header refresh is on disk but not counted in the
    header. Extends the declared sizes to the whole frames present. Returns True if it changed anything.
    A file whose data no longer fits the 32-bit sizes is left as it is (never a crash at start-up)."""
    try:
        size = os.path.getsize(path)
        if size < 44 or size - 44 > 0xFFFFFFFF - 36:
            return False
        with open(path, "r+b") as f:
            head = f.read(44)
            if head[0:4] != b"RIFF" or head[8:12] != b"WAVE" or head[36:40] != b"data":
                return False
            block = struct.unpack("<H", head[32:34])[0] or 1
            declared = struct.unpack("<I", head[40:44])[0]
            actual = ((size - 44) // block) * block
            if declared == actual and struct.unpack("<I", head[4:8])[0] == 36 + actual:
                return False
            f.seek(4)
            f.write(struct.pack("<I", 36 + actual))
            f.seek(40)
            f.write(struct.pack("<I", actual))
            f.flush()
            os.fsync(f.fileno())
        return True
    except (OSError, struct.error):
        return False


class Wav24Writer:
    """Mono 24-bit PCM WAV that is valid on disk while it grows: the RIFF / data sizes are rewritten
    and the file is fsynced every `sync_seconds` (and on close). It is opened with "xb", so it can never
    overwrite an existing file (a second take into the same folder once replaced the first). The file is
    unbuffered: a failed write (disk full, drive removed) leaves nothing behind in a buffer, and
    rollback() takes back exactly the bytes that were not committed."""

    def __init__(self, path, sample_rate, sync_seconds=1.0, clock=time.monotonic, max_data_bytes=WAV_MAX_DATA_BYTES):
        self.path = Path(path)
        self.sample_rate = int(sample_rate)
        self.sync_seconds = float(sync_seconds)
        self.max_data_bytes = int(max_data_bytes)
        self._clock = clock
        self.data_bytes = 0
        # SHA-256 of the PCM bytes as they are committed: compared later with the file on disk, it proves
        # the stem holds exactly what was captured.
        self._pcm_hash = hashlib.sha256()
        self.pcm_sha256 = None
        self._dirty = False  # bytes past the committed data that a rollback could not remove yet
        self._last_sync = clock()
        self._f = open(self.path, "xb", buffering=0)
        try:
            self._write_all(wav_header(self.sample_rate, 1, 24, 0))
            self._sync()
        except Exception:
            self._f.close()
            self._f = None
            try:
                os.remove(self.path)
            except OSError:
                pass
            raise

    @property
    def frames(self):
        return self.data_bytes // 3

    def room(self):
        """Bytes this file can still take before its 32-bit sizes would overflow."""
        return self.max_data_bytes - self.data_bytes

    def _write_all(self, data):
        view = memoryview(data)
        while len(view):
            n = self._f.write(view)
            if not n:
                raise OSError("The disk did not take the data.")
            view = view[n:]

    def write_bytes(self, data):
        """Appends PCM bytes without counting them yet: commit() makes them part of the stem, rollback()
        takes them back (when the other channel could not take the same block)."""
        if self._dirty:
            self._f.seek(44 + self.data_bytes)
            self._f.truncate()
            self._dirty = False
        try:
            self._write_all(data)
        except Exception:
            self.rollback()
            raise

    def commit(self, data):
        """Counts bytes that write_bytes() wrote. It cannot fail: the header refresh is sync_if_due()."""
        self._pcm_hash.update(data)
        self.data_bytes += len(data)

    def sync_if_due(self):
        if self._clock() - self._last_sync >= self.sync_seconds:
            self._sync()

    def rollback(self):
        try:
            self._f.seek(44 + self.data_bytes)
            self._f.truncate()
            self._dirty = False
        except Exception:
            self._dirty = True

    def write(self, samples):
        data = floats_to_pcm24(samples)
        if not data:
            return
        self.write_bytes(data)
        self.commit(data)
        self.sync_if_due()

    def _sync(self):
        f = self._f
        end = f.tell()
        try:
            f.seek(4)
            self._write_all(struct.pack("<I", 36 + self.data_bytes))
            f.seek(40)
            self._write_all(struct.pack("<I", self.data_bytes))
        finally:
            # Back to the end whatever happened: a position left at the header would have the next block
            # overwrite it (and every block after it).
            f.seek(end)
        os.fsync(f.fileno())
        self._last_sync = self._clock()

    def close(self):
        if self._f is not None:
            try:
                if self._dirty:
                    self.rollback()
                self._sync()
            finally:
                self._f.close()
                self._f = None
                self.pcm_sha256 = self._pcm_hash.hexdigest()


def segment_name(stem_name, segment):
    """Ch1_Vocals_DRY.wav, then Ch1_Vocals_DRY.part2.wav, .part3.wav, ..."""
    if segment <= 1:
        return stem_name
    base, ext = os.path.splitext(stem_name)
    return f"{base}.part{segment}{ext}"


def _gap_reason(dropped, failed):
    if dropped and failed:
        return "the disk could not keep up, and a write failed"
    if dropped:
        return "the disk could not keep up"
    if failed:
        return "a write failed"
    return "audio was missing"


# ---------------------------------------------------------------------------------------------------
# Stem recorder: capture thread -> queue -> writer thread
# ---------------------------------------------------------------------------------------------------
class StemRecorder:
    """Writes the routed CH1 / CH2 blocks exactly as captured. `feed` never blocks the audio thread.

    The stems never change silently:
    - a session folder holds one recording: a second take into it is refused, nothing is overwritten;
    - CH1 and CH2 are written together or not at all, so they stay sample-aligned;
    - every block carries its place in the capture, and audio that could not be written (the disk too
      slow for the queue, a failed write) is replaced by silence of the same length in that place, so
      the stems keep real time; every such gap is listed in the manifest;
    - free space is checked every few seconds: a warning below 2 GB, and below 256 MB the recording stops
      by itself and both stems are closed as valid WAVs;
    - past 4 GiB (about 8 hours) each stem continues in a numbered segment;
    - only the writer thread closes the stems, so a slow disk can never have them closed under it.
    """

    def __init__(self, sync_seconds=1.0, queue_blocks=4096, free_space=None, max_segment_bytes=WAV_MAX_DATA_BYTES, clock=time.monotonic, on_finish=None):
        self.sync_seconds = sync_seconds
        self.queue_blocks = queue_blocks
        self.max_segment_bytes = int(max_segment_bytes)
        self._free_space = free_space or (lambda path: shutil.disk_usage(str(path)).free)
        self._clock = clock
        # Called on the writer thread with the summary whenever a recording ends (asked or by itself).
        self.on_finish = on_finish
        self._lock = threading.Lock()
        self._gap_lock = threading.Lock()
        self._manifest_lock = threading.Lock()
        self._q = None
        self._thread = None
        self._w1 = None
        self._w2 = None
        self.state = "idle"
        self.session = None
        self._reset_counters()
        self.last_summary = None

    def _reset_counters(self):
        self.frames = 0  # frames in the stems: the audio and any silence put in for missing audio
        self.fed_frames = 0  # frames the capture handed over
        self.dropped_frames = 0  # of those, frames the queue had no room for
        self.unwritten_frames = 0  # captured but not in the stems when the recording ended
        self.write_errors = 0
        self.last_error = None
        self.started_at = None
        self.stopped_at = None
        self.stop_reason = None
        self.gaps = []
        self._dropped_since_pad = 0
        self._failed_since_pad = 0
        self.segment = 1
        self.segments = []
        self.free_bytes = None
        self.low_space = False
        self._next_space_check = 0.0
        self._created = []
        self._session_dir = None
        self._dir_created = False

    def _active_dir(self):
        d = self._session_dir if self.state != "idle" else None
        return os.path.normcase(os.path.realpath(str(d))) if d is not None else None

    def protects(self, path):
        """True for a file of the take being recorded (its stems, every segment, the manifest) or a name it
        will use for one: nothing else may write, truncate, copy over, move or delete it (audit P2.9)."""
        active = self._active_dir()
        if active is None:
            return False
        try:
            p = os.path.normcase(os.path.realpath(str(path)))
        except Exception:
            return True
        if os.path.dirname(p) != active:
            return False
        name = os.path.basename(p)
        if name.startswith(os.path.normcase(RECORDING_MANIFEST)):
            return True
        return any(name.startswith(os.path.normcase(os.path.splitext(stem)[0])) for stem in (STEM_CH1, STEM_CH2))

    def records_under(self, path):
        """True when the take being recorded is in this folder (or is this folder)."""
        active = self._active_dir()
        if active is None:
            return False
        try:
            p = os.path.normcase(os.path.realpath(str(path)))
        except Exception:
            return True
        return active == p or active.startswith(p.rstrip(os.sep) + os.sep)

    def start(self, session_dir, session_date, session_uid, sample_rate, meta=None):
        with self._lock:
            if self.state != "idle":
                raise StorageError("A recording is already running.", "busy")
            session_dir = Path(session_dir)
            if any((session_dir / n).exists() for n in (STEM_CH1, STEM_CH2, RECORDING_MANIFEST)):
                raise StorageError(
                    "This session folder already holds a recording, so a new take cannot go into it. "
                    "The studio starts each take in a folder of its own.",
                    "exists",
                )
            self._reset_counters()
            self._dir_created = not session_dir.exists()
            session_dir.mkdir(parents=True, exist_ok=True)
            self._session_dir = session_dir
            try:
                self._w1 = self._open(STEM_CH1, sample_rate, 1)
                try:
                    self._w2 = self._open(STEM_CH2, sample_rate, 1)
                except Exception:
                    self._discard(self._w1)
                    raise
            except Exception:
                self._w1 = self._w2 = None
                self._remove_dir_if_ours()
                raise
            self._q = queue.Queue(maxsize=self.queue_blocks)
            self.started_at = time.time()
            self.session = {
                "sessionDate": session_date,
                "sessionUid": session_uid,
                "dir": str(session_dir),
                "sampleRate": int(sample_rate),
                "bitDepth": 24,
                "meta": dict(meta or {}),
            }
            self._created.append(session_dir / RECORDING_MANIFEST)
            self.state = "recording"
            self._thread = threading.Thread(target=self._run, name="bp-stem-writer", daemon=True)
            self._thread.start()
        self._write_manifest(final=False)
        return self.status()

    def _open(self, stem_name, sample_rate, segment):
        path = self._session_dir / segment_name(stem_name, segment)
        w = Wav24Writer(path, sample_rate, self.sync_seconds, max_data_bytes=self.max_segment_bytes)
        self._created.append(path)
        return w

    def _discard(self, writer):
        """Removes a stem this recording just created and never used."""
        try:
            writer.close()
        except Exception:
            pass
        try:
            os.remove(writer.path)
        except OSError:
            pass
        try:
            self._created.remove(writer.path)
        except ValueError:
            pass

    def _remove_dir_if_ours(self):
        if self._dir_created and self._session_dir is not None:
            try:
                self._session_dir.rmdir()  # only when empty
            except OSError:
                pass

    def feed(self, ch1, ch2, frames):
        """Called from the capture thread with the routed buses (lists of floats; None = silent bus)."""
        q = self._q
        if self.state != "recording" or q is None or frames <= 0:
            return
        n = int(frames)
        pos = self.fed_frames
        self.fed_frames = pos + n
        try:
            q.put_nowait((ch1, ch2, n, pos))
        except queue.Full:
            self.dropped_frames += n
            with self._gap_lock:
                self._dropped_since_pad += n

    def _run(self):
        reason = "error"
        try:
            reason = self._write_loop()
        except Exception as err:  # a bug must still leave two closed, valid stems
            self.write_errors += 1
            self.last_error = f"The stem writer stopped: {err}"
        finally:
            self._finish(reason)

    def _write_loop(self):
        q = self._q
        while True:
            item = q.get()
            if item is None:
                break
            if not self._space_ok():
                return "disk_full"
            self._write_item(item)
        while True:  # a block the capture handed over while the stop was being asked
            try:
                item = q.get_nowait()
            except queue.Empty:
                break
            if item is not None:
                self._write_item(item)
        self._pad_to(self.fed_frames)  # audio dropped at the very end
        return "stopped"

    def _write_item(self, item):
        ch1, ch2, n, pos = item
        if pos > self.frames and not self._pad_to(pos):
            self._failed_since_pad += n  # the stems are still behind: this block cannot go in its place
            return
        d1 = floats_to_pcm24(ch1) if ch1 is not None else bytes(3 * n)
        d2 = floats_to_pcm24(ch2) if ch2 is not None else bytes(3 * n)
        if not self._write_block(d1, d2, n):
            self._failed_since_pad += n

    def _write_block(self, d1, d2, n):
        """Both channels or neither, so CH1 and CH2 stay sample-aligned. True when written."""
        try:
            if self._w1.room() < len(d1):
                self._roll_over()
            self._w1.write_bytes(d1)
            try:
                self._w2.write_bytes(d2)
            except Exception:
                self._w1.rollback()
                raise
        except Exception as err:  # disk full, device removed, ...
            self.write_errors += 1
            self.last_error = str(err)
            return False
        self._w1.commit(d1)
        self._w2.commit(d2)
        self.frames += n
        for w in (self._w1, self._w2):
            try:
                w.sync_if_due()
            except Exception as err:  # the audio is written; only the header refresh failed
                self.write_errors += 1
                self.last_error = str(err)
        return True

    def _pad_to(self, pos):
        """Silence up to capture frame `pos` for audio that could not be written, so the stems keep real
        time. True when the stems reach `pos`."""
        at = self.frames
        if pos <= at:
            return True
        while self.frames < pos:
            k = min(pos - self.frames, 48000)
            silence = bytes(3 * k)
            if not self._write_block(silence, silence, k):
                break
        written = self.frames - at
        if written:
            with self._gap_lock:
                reason = _gap_reason(self._dropped_since_pad, self._failed_since_pad)
                if self.frames >= pos:
                    self._dropped_since_pad = 0
                    self._failed_since_pad = 0
            last = self.gaps[-1] if self.gaps else None
            if last and last["atFrame"] + last["frames"] == at and last["reason"] == reason:
                last["frames"] += written
            else:
                self.gaps.append({"atFrame": at, "frames": written, "reason": reason})
        return self.frames >= pos

    def _roll_over(self):
        """Close both stems at the same frame and continue in the next numbered segment. The next pair is
        opened first: if that fails, the current stems stay open and nothing is lost but the block."""
        rate = self._w1.sample_rate
        nxt = self.segment + 1
        n1 = self._open(STEM_CH1, rate, nxt)
        try:
            n2 = self._open(STEM_CH2, rate, nxt)
        except Exception:
            self._discard(n1)
            raise
        old1, old2 = self._w1, self._w2
        for w in (old1, old2):
            try:
                w.close()
            except Exception as err:
                self.write_errors += 1
                self.last_error = str(err)
        self.segments.append(
            {
                "ch1": old1.path.name,
                "ch2": old2.path.name,
                "frames": old1.frames,
                "pcmSha256": {"ch1": old1.pcm_sha256, "ch2": old2.pcm_sha256},
            }
        )
        self.segment = nxt
        self._w1, self._w2 = n1, n2
        self._write_manifest(final=False)

    def _space_ok(self):
        """Free space every few seconds: a warning below 2 GB, False below 256 MB."""
        now = self._clock()
        if now < self._next_space_check:
            return True
        self._next_space_check = now + FREE_SPACE_POLL_SECONDS
        try:
            self.free_bytes = int(self._free_space(self._session_dir))
        except Exception:
            return True
        self.low_space = self.free_bytes < RECORDING_WARN_FREE_BYTES
        return self.free_bytes >= RECORDING_STOP_FREE_BYTES

    def stop(self, timeout=30.0):
        """Ends the recording and waits while the writer finishes the queue and closes both stems.
        Returns the summary (with "files"). A disk that stops responding for `timeout` seconds gets a
        status with an error instead; the writer still closes the stems as soon as the disk responds."""
        with self._lock:
            if self.state == "idle":
                return self.last_summary or self.status()
            thread, q = self._thread, self._q
            ask = self.state == "recording"
            self.state = "stopping"
        if ask and q is not None:
            while thread is not None and thread.is_alive():
                try:
                    q.put(None, timeout=0.25)
                    break
                except queue.Full:
                    continue
        self._wait_for_writer(thread, timeout)
        with self._lock:
            if self.state == "idle":
                return self.last_summary
        st = self.status()
        st["lastError"] = (
            "The disk stopped responding while the stems were being closed. They are closed as soon as it "
            "responds again: do not unplug the drive."
        )
        return st

    def _wait_for_writer(self, thread, timeout):
        if thread is None:
            return
        last = self.frames
        quiet_since = time.monotonic()
        while thread.is_alive():
            thread.join(0.2)
            if self.frames != last:
                last, quiet_since = self.frames, time.monotonic()
            elif time.monotonic() - quiet_since >= timeout:
                return

    def _finish(self, reason):
        """Runs on the writer thread when it ends (a stop, a nearly full disk or an error): closes both
        stems and writes the final manifest."""
        with self._lock:
            self.state = "stopping"
        for w in (self._w1, self._w2):
            if w is None:
                continue
            try:
                w.close()
            except Exception as err:
                self.write_errors += 1
                self.last_error = str(err)
        self.stopped_at = time.time()
        self.stop_reason = reason
        self.unwritten_frames = max(0, self.fed_frames - self.frames)
        self._write_manifest(final=True)
        summary = self.status()
        summary["state"] = "stopped"
        summary["files"] = self._files()
        with self._lock:
            self.state = "idle"
            self._q = None
            self.last_summary = summary
        callback = self.on_finish
        if callback is not None:
            try:
                callback(summary)
            except Exception:
                pass
        return summary

    def _files(self):
        files = []
        for seg in self.segments:
            files.append({"name": seg["ch1"], "frames": seg["frames"], "pcmSha256": seg["pcmSha256"]["ch1"]})
            files.append({"name": seg["ch2"], "frames": seg["frames"], "pcmSha256": seg["pcmSha256"]["ch2"]})
        for w in (self._w1, self._w2):
            if w is not None:
                files.append({"name": w.path.name, "bytes": 44 + w.data_bytes, "frames": w.frames, "pcmSha256": w.pcm_sha256})
        return files

    def discard_if_empty(self):
        """After a start that captured nothing (the interface never delivered audio): remove exactly what
        that start created, and the session folder only if it made it and it is now empty."""
        if self.state != "idle" or self.frames > 0:
            return False
        for path in self._created:
            try:
                os.remove(path)
            except OSError:
                pass
        self._created = []
        self._remove_dir_if_ours()
        return True

    def status(self):
        sess = self.session or {}
        rate = sess.get("sampleRate") or 48000
        q = self._q
        return {
            "state": self.state,
            "sessionDate": sess.get("sessionDate"),
            "sessionUid": sess.get("sessionUid"),
            "sampleRate": rate,
            "bitDepth": 24,
            "frames": self.frames,
            "seconds": round(self.frames / rate, 3) if rate else 0,
            "capturedFrames": self.fed_frames,
            "droppedFrames": self.dropped_frames,
            "unwrittenFrames": self.unwritten_frames,
            "writeErrors": self.write_errors,
            "lastError": self.last_error,
            "gaps": [dict(g) for g in self.gaps],
            "segment": self.segment,
            "freeBytes": self.free_bytes,
            "lowSpace": self.low_space,
            "stopReason": self.stop_reason,
            "queueDepth": q.qsize() if q is not None else 0,
            "startedAt": self.started_at,
        }

    def _write_manifest(self, final):
        sess = self.session or {}
        meta = dict(sess.get("meta") or {})
        doc = {
            "schemaVersion": 2,
            "writtenBy": "BhajanPlanner audio bridge",
            "sessionDate": sess.get("sessionDate"),
            "sessionUid": sess.get("sessionUid"),
            "sampleRate": sess.get("sampleRate"),
            "bitDepth": 24,
            "format": "pcm_s24le mono WAV per channel",
            "bitExact": bool(meta.pop("bitExact", True)),
            "stems": {"ch1": STEM_CH1, "ch2": STEM_CH2},
            "device": meta,
            "startedAt": self.started_at,
            "stoppedAt": self.stopped_at,
            "stopReason": self.stop_reason,
            "frames": self.frames,
            "capturedFrames": self.fed_frames,
            "droppedFrames": self.dropped_frames,
            "unwrittenFrames": self.unwritten_frames,
            "writeErrors": self.write_errors,
            "gaps": [dict(g) for g in self.gaps],
            "final": bool(final),
        }
        last_hashes = None
        if final and self._w1 is not None and self._w2 is not None:
            last_hashes = {"ch1": self._w1.pcm_sha256, "ch2": self._w2.pcm_sha256}
            doc["pcmSha256"] = last_hashes  # the last (or only) segment
        if self.segments or self.segment > 1:
            current = []
            if self._w1 is not None and self._w2 is not None:
                current = [{"ch1": self._w1.path.name, "ch2": self._w2.path.name, "frames": self._w1.frames}]
                if last_hashes:
                    current[0]["pcmSha256"] = last_hashes
            doc["segments"] = [dict(s, pcmSha256=dict(s["pcmSha256"])) for s in self.segments] + current
        with self._manifest_lock:
            try:
                target = Path(sess.get("dir")) / RECORDING_MANIFEST
                tmp = target.with_name(target.name + ".tmp")
                tmp.write_text(json.dumps(doc, indent=2), encoding="utf-8")
                os.replace(tmp, target)
            except Exception:
                pass


# ---------------------------------------------------------------------------------------------------
# The store: path checks + file operations for the browser
# ---------------------------------------------------------------------------------------------------
class RecordingsStore:
    def __init__(self, root, recorder=None):
        self.set_root(root)
        # The bridge's StemRecorder: the take it is recording cannot be changed through the store.
        self.recorder = recorder

    def set_root(self, root):
        root = normalize_root(root)
        problem = local_folder_problem(root)
        if problem:
            raise StorageError(*problem)
        root.mkdir(parents=True, exist_ok=True)
        (root / RECORDINGS_DIR).mkdir(exist_ok=True)
        self.root = Path(os.path.realpath(str(root)))
        self._root_norm = os.path.normcase(str(self.root))

    def info(self):
        try:
            free = shutil.disk_usage(str(self.root)).free
        except OSError:
            free = None
        return {"name": ROOT_NAME, "path": str(self.root), "freeBytes": free, "lowSpace": bool(free is not None and free < LOW_FREE_WARNING_BYTES)}

    def resolve(self, parts):
        if not isinstance(parts, (list, tuple)) or len(parts) > MAX_PATH_DEPTH:
            raise StorageError("Invalid path.")
        p = self.root
        for seg in parts:
            seg = str(seg)
            if not SAFE_SEGMENT.match(seg) or seg.endswith((".", " ")) or WINDOWS_RESERVED.match(seg):
                raise StorageError(f"Invalid name: {seg[:40]!r}")
            if seg.lower().endswith(BLOCKED_SUFFIXES):
                raise StorageError(f"Plugins and programs cannot be kept in the recordings folder: {seg[:40]!r}", "forbidden")
            p = p / seg
        real = os.path.normcase(os.path.realpath(str(p)))
        if real != self._root_norm and not real.startswith(self._root_norm + os.sep):
            raise StorageError("Path is outside the recordings folder.")
        return p

    def session_dir(self, session_date, session_uid, create=False):
        if not SAFE_DATE.match(str(session_date or "")) or not SAFE_UID.match(str(session_uid or "")):
            raise StorageError("Invalid session date or id.")
        p = self.resolve([RECORDINGS_DIR, session_date, session_uid])
        if create:
            p.mkdir(parents=True, exist_ok=True)
        return p

    # -- operations (all paths are segment lists relative to the root) ------------------------------
    def stat(self, parts):
        p = self.resolve(parts)
        try:
            st = p.stat()
        except FileNotFoundError:
            return {"kind": None}
        kind = "directory" if p.is_dir() else "file"
        return {"kind": kind, "size": 0 if kind == "directory" else st.st_size, "mtime": int(st.st_mtime * 1000)}

    def list(self, parts):
        p = self.resolve(parts)
        if not p.is_dir():
            raise StorageError("Not a folder.", "not_found")
        entries = []
        for child in sorted(p.iterdir(), key=lambda c: c.name):
            name = child.name
            if name.endswith(SWAP_SUFFIX) or not SAFE_SEGMENT.match(name):
                continue
            try:
                st = child.stat()
            except OSError:
                continue
            is_dir = child.is_dir()
            entries.append({"name": name, "kind": "directory" if is_dir else "file", "size": 0 if is_dir else st.st_size, "mtime": int(st.st_mtime * 1000)})
        return entries

    @staticmethod
    def _refuse_unwritable_kind(path):
        name = Path(path).name
        swap = SWAP_OF.match(name)
        if not (swap.group(1) if swap else name).lower().endswith(WRITABLE_FILE_SUFFIXES):
            raise StorageError(f"Only audio, JSON, CSV and text files can be written here: {name[:40]!r}", "forbidden")

    def _refuse_active_take(self, path):
        if self.recorder is not None and self.recorder.protects(path):
            raise StorageError("This file belongs to the take being recorded: it cannot be changed now.", "busy")

    def _refuse_low_space(self, extra_bytes):
        try:
            free = shutil.disk_usage(str(self.root)).free
        except OSError:
            return
        if free - extra_bytes < MIN_FREE_AFTER_WRITE:
            raise StorageError("The recordings drive is almost full. Free some space first.", "no_space")

    def mkdir(self, parts):
        p = self.resolve(parts)
        self._refuse_active_take(p)
        if p.exists() and not p.is_dir():
            raise StorageError("A file with that name exists.", "type_mismatch")
        p.mkdir(parents=True, exist_ok=True)
        return {"kind": "directory"}

    def read(self, parts, offset, length):
        p = self.resolve(parts)
        if not p.is_file():
            raise StorageError("File not found.", "not_found")
        offset = max(0, int(offset or 0))
        length = max(0, min(MAX_READ_BYTES, int(length if length is not None else MAX_READ_BYTES)))
        with open(p, "rb") as f:
            f.seek(offset)
            return f.read(length)

    def write(self, parts, offset, data):
        """Writes `data` at `offset`, which is at most the file's current size (a write cannot leave a hole,
        so one request cannot claim gigabytes of disk), up to MAX_FILE_BYTES."""
        p = self.resolve(parts)
        self._refuse_unwritable_kind(p)
        self._refuse_active_take(p)
        if not p.parent.is_dir():
            raise StorageError("Folder not found.", "not_found")
        if p.exists() and not p.is_file():
            raise StorageError("A folder with that name exists.", "type_mismatch")
        offset = _byte_count(offset, "offset")
        current = p.stat().st_size if p.exists() else 0
        if offset > current:
            raise StorageError("A write cannot start past the end of the file.")
        end = offset + len(data)
        if end > MAX_FILE_BYTES:
            raise StorageError("A file in the recordings folder can be at most 16 GB.", "too_large")
        if end > current:
            self._refuse_low_space(end - current)
        mode = "r+b" if p.exists() else "w+b"
        with open(p, mode) as f:
            f.seek(offset)
            f.write(data)
            f.seek(0, os.SEEK_END)
            size = f.tell()
        return {"size": size}

    def hash(self, parts):
        """SHA-256 of a whole file, and for a WAV also of its PCM data alone (what the stem writer
        fingerprinted while recording). Read in 4 MB pieces, so a 2 GB master costs no memory."""
        p = self.resolve(parts)
        if not p.is_file():
            raise StorageError("File not found.", "not_found")
        whole = hashlib.sha256()
        pcm = None
        data_start = data_end = None
        size = p.stat().st_size
        with open(p, "rb") as f:
            head = f.read(min(size, 1 << 16))
            if len(head) >= 12 and head[0:4] == b"RIFF" and head[8:12] == b"WAVE":
                pos = 12
                while pos + 8 <= len(head):
                    cid = head[pos:pos + 4]
                    clen = struct.unpack("<I", head[pos + 4:pos + 8])[0]
                    if cid == b"data":
                        data_start = pos + 8
                        data_end = min(size, data_start + clen) if clen else size
                        break
                    pos += 8 + clen + (clen & 1)
            if data_start is not None:
                pcm = hashlib.sha256()
            f.seek(0)
            offset = 0
            while True:
                chunk = f.read(4 << 20)
                if not chunk:
                    break
                whole.update(chunk)
                if pcm is not None:
                    lo = max(offset, data_start)
                    hi = min(offset + len(chunk), data_end)
                    if hi > lo:
                        pcm.update(chunk[lo - offset:hi - offset])
                offset += len(chunk)
        out = {"size": size, "sha256": whole.hexdigest()}
        if pcm is not None:
            out["pcmSha256"] = pcm.hexdigest()
            out["pcmBytes"] = data_end - data_start
        return out

    def truncate(self, parts, size):
        """Shortens a file (or makes an empty one). Growing a file this way is refused: it would claim disk
        space without writing anything."""
        p = self.resolve(parts)
        self._refuse_unwritable_kind(p)
        self._refuse_active_take(p)
        if not p.parent.is_dir():
            raise StorageError("Folder not found.", "not_found")
        if p.exists() and not p.is_file():
            raise StorageError("A folder with that name exists.", "type_mismatch")
        size = _byte_count(size, "size")
        current = p.stat().st_size if p.exists() else 0
        if size > current:
            raise StorageError("A file can only be shortened.")
        with open(p, "r+b" if p.exists() else "w+b") as f:
            f.truncate(size)
        return {"size": size}

    def copy(self, parts, to_parts):
        src, dst = self.resolve(parts), self.resolve(to_parts)
        self._refuse_unwritable_kind(dst)
        self._refuse_active_take(dst)
        if not src.is_file():
            raise StorageError("File not found.", "not_found")
        if dst.exists() and not dst.is_file():
            raise StorageError("A folder with that name exists.", "type_mismatch")
        grows = src.stat().st_size - (dst.stat().st_size if dst.exists() else 0)
        if grows > 0:
            self._refuse_low_space(grows)
        shutil.copyfile(src, dst)
        return {"size": dst.stat().st_size}

    def move(self, parts, to_parts):
        """Atomic replace (commits a .bpswap write). The data is fsynced before the rename."""
        src, dst = self.resolve(parts), self.resolve(to_parts)
        self._refuse_unwritable_kind(dst)
        self._refuse_active_take(src)
        self._refuse_active_take(dst)
        if not src.is_file():
            raise StorageError("File not found.", "not_found")
        with open(src, "r+b") as f:
            os.fsync(f.fileno())
        os.replace(src, dst)
        return {"size": dst.stat().st_size}

    def remove(self, parts, recursive=False):
        if len(parts) < 2:
            raise StorageError("The recordings folder itself cannot be removed.")
        p = self.resolve(parts)
        self._refuse_active_take(p)
        if self.recorder is not None and self.recorder.records_under(p):
            raise StorageError("This folder holds the take being recorded: it cannot be removed now.", "busy")
        if p.is_dir():
            if recursive:
                shutil.rmtree(p)
            else:
                p.rmdir()
        elif p.exists():
            p.unlink()
        else:
            raise StorageError("Not found.", "not_found")
        return {}

    def trash(self, parts, busy_dir=None):
        """"Delete" for a session: moves Recordings/<date>/<uid> to Deleted/<date>/<uid> (then _2, _3, ...)
        on the same disk in one rename. Nothing is erased; it can be moved back. `busy_dir` is the folder
        being recorded, which is refused."""
        if not isinstance(parts, (list, tuple)) or len(parts) != 3 or str(parts[0]) != RECORDINGS_DIR:
            raise StorageError("Only a session folder (Recordings/<date>/<id>) can be moved to Deleted.")
        date, uid = str(parts[1]), str(parts[2])
        if not SAFE_DATE.match(date) or not SAFE_UID.match(uid):
            raise StorageError("Invalid session.")
        src = self.resolve(parts)
        if not src.is_dir():
            raise StorageError("Not found.", "not_found")
        if busy_dir is not None and os.path.normcase(os.path.realpath(str(busy_dir))) == os.path.normcase(os.path.realpath(str(src))):
            raise StorageError("This session is being recorded: it cannot be deleted.", "busy")
        dest_date = self.resolve([DELETED_DIR, date])
        dest_date.mkdir(parents=True, exist_ok=True)
        name, n = uid, 2
        while (dest_date / name).exists():
            name, n = f"{uid}_{n}", n + 1
        os.rename(src, dest_date / name)  # never replaces anything
        try:
            src.parent.rmdir()  # the date folder, when it is now empty
        except OSError:
            pass
        return {"path": [DELETED_DIR, date, name]}

    def adopt_swaps(self, parts):
        """After a crash: the part a browser was writing is still on disk as <part>.<random>.bpswap (it is
        renamed into place only on close). In a `.parts` folder, a swap whose part is missing or shorter
        becomes the part, so the crash loses nothing that reached the disk."""
        d = self.resolve(parts)
        if not d.is_dir() or not d.name.endswith(PARTS_SUFFIX):
            raise StorageError("Only a .parts folder can adopt its swap files.")
        adopted = []
        for p in sorted(d.iterdir(), key=lambda c: c.name):
            m = PART_SWAP_NAME.match(p.name)
            if not m or not p.is_file():
                continue
            target = d / m.group(1)
            try:
                if target.exists() and target.stat().st_size >= p.stat().st_size:
                    continue  # the committed part is complete: the swap is a leftover
                with open(p, "r+b") as f:
                    os.fsync(f.fileno())
                os.replace(p, target)
                adopted.append(target.name)
            except OSError:
                continue
        return {"adopted": adopted}

    def repair_recent_stems(self, max_sessions=50):
        """Startup check: fix the header of stems a crash left mid-session (newest sessions first)."""
        rec = self.root / RECORDINGS_DIR
        sessions = []
        try:
            for date_dir in rec.iterdir():
                if date_dir.is_dir():
                    sessions.extend(d for d in date_dir.iterdir() if d.is_dir())
        except OSError:
            return []
        def mtime(d):
            try:
                return d.stat().st_mtime
            except OSError:  # removed while we looked
                return 0.0

        sessions.sort(key=mtime, reverse=True)
        repaired = []
        stem_bases = tuple(os.path.splitext(n)[0] for n in (STEM_CH1, STEM_CH2))
        for d in sessions[:max_sessions]:
            try:
                manifest = json.loads((d / RECORDING_MANIFEST).read_text(encoding="utf-8"))
                if isinstance(manifest, dict) and manifest.get("final"):
                    continue  # closed properly: its headers are exact, nothing to repair
            except (OSError, ValueError):
                pass
            try:
                names = [p.name for p in d.iterdir() if p.suffix.lower() == ".wav" and p.name.startswith(stem_bases)]
            except OSError:
                continue
            for name in names:  # the stems and their numbered segments (.part2.wav, ...)
                if repair_wav_header(d / name):
                    repaired.append(str(d / name))
        return repaired


def new_swap_name(name):
    return f"{name}.{uuid.uuid4().hex[:10]}{SWAP_SUFFIX}"
