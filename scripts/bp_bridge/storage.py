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
MAX_READ_BYTES = 8 * 1024 * 1024
MAX_PATH_DEPTH = 8
MIN_FREE_BYTES_TO_RECORD = 512 * 1024 * 1024
LOW_FREE_WARNING_BYTES = 4 * 1024 * 1024 * 1024  # about three hours of two 24-bit stems + stream copy

SAFE_SEGMENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.()\-]{0,127}$")
WINDOWS_RESERVED = re.compile(r"^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$", re.IGNORECASE)
SAFE_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
SAFE_UID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.\-]{0,95}$")


class StorageError(Exception):
    """A request the store refuses (bad path, missing file, outside the root, ...)."""

    def __init__(self, message, code="invalid"):
        super().__init__(message)
        self.code = code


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


def cloud_sync_roots():
    """Folders that sync to the cloud (OneDrive). Raw recordings must never live under them."""
    roots = []
    for key in ("OneDrive", "OneDriveConsumer", "OneDriveCommercial"):
        val = os.environ.get(key)
        if val:
            roots.append(os.path.normcase(os.path.realpath(val)))
    return roots


def is_cloud_synced(path):
    real = os.path.normcase(os.path.realpath(str(path)))
    return any(real == r or real.startswith(r + os.sep) for r in cloud_sync_roots())


# The studio laptop keeps every session on its E: drive (labelled "Personal"): C: is the small system
# drive. This is the folder used when none was chosen (--recordings-dir, BP_RECORDINGS_DIR or a folder
# picked from the studio). A computer without a fixed local E: drive uses Music/BhajanPlanner instead.
PREFERRED_DEFAULT_ROOTS = (r"E:\BhajanPlanner",)

DRIVE_FIXED = 3  # GetDriveTypeW: a local disk (not removable, network, optical or RAM disk)


def is_fixed_local_drive(path):
    """True when `path` lies on a fixed local disk that is present right now."""
    anchor = Path(str(path)).anchor
    if not anchor or not os.path.isdir(anchor):
        return False
    if os.name != "nt":
        return True
    try:
        import ctypes

        return ctypes.windll.kernel32.GetDriveTypeW(ctypes.c_wchar_p(anchor)) == DRIVE_FIXED
    except Exception:
        return False


def default_root(preferred=PREFERRED_DEFAULT_ROOTS):
    for raw in preferred:
        p = Path(raw)
        if is_fixed_local_drive(p) and not is_cloud_synced(p):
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
    header. Extends the declared sizes to the whole frames present. Returns True if it changed anything."""
    try:
        size = os.path.getsize(path)
        if size < 44:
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
    except OSError:
        return False


class Wav24Writer:
    """Mono 24-bit PCM WAV that is valid on disk while it grows: the RIFF / data sizes are rewritten
    and the file is fsynced every `sync_seconds` (and on close)."""

    def __init__(self, path, sample_rate, sync_seconds=1.0, clock=time.monotonic):
        self.path = Path(path)
        self.sample_rate = int(sample_rate)
        self.sync_seconds = float(sync_seconds)
        self._clock = clock
        self.data_bytes = 0
        # SHA-256 of the PCM bytes as they are written: compared later with the file on disk, it proves the
        # stem holds exactly what was captured.
        self._pcm_hash = hashlib.sha256()
        self.pcm_sha256 = None
        self._f = open(self.path, "w+b")
        self._f.write(wav_header(self.sample_rate, 1, 24, 0))
        self._sync()

    @property
    def frames(self):
        return self.data_bytes // 3

    def write(self, samples):
        data = floats_to_pcm24(samples)
        if not data:
            return
        self._f.write(data)
        self._pcm_hash.update(data)
        self.data_bytes += len(data)
        if self._clock() - self._last_sync >= self.sync_seconds:
            self._sync()

    def _sync(self):
        f = self._f
        f.flush()
        end = f.tell()
        f.seek(4)
        f.write(struct.pack("<I", 36 + self.data_bytes))
        f.seek(40)
        f.write(struct.pack("<I", self.data_bytes))
        f.seek(end)
        f.flush()
        os.fsync(f.fileno())
        self._last_sync = self._clock()

    def close(self):
        if self._f is not None:
            self._sync()
            self._f.close()
            self._f = None
            self.pcm_sha256 = self._pcm_hash.hexdigest()


# ---------------------------------------------------------------------------------------------------
# Stem recorder: capture thread -> queue -> writer thread
# ---------------------------------------------------------------------------------------------------
class StemRecorder:
    """Writes the routed CH1 / CH2 blocks exactly as captured. `feed` never blocks the audio thread;
    if the disk stalls for longer than the queue (~40 s at 512-frame blocks) the overflow is counted."""

    def __init__(self, sync_seconds=1.0, queue_blocks=4096):
        self.sync_seconds = sync_seconds
        self.queue_blocks = queue_blocks
        self._lock = threading.Lock()
        self._q = None
        self._thread = None
        self._w1 = None
        self._w2 = None
        self.state = "idle"
        self.session = None
        self.frames = 0
        self.dropped_frames = 0
        self.write_errors = 0
        self.last_error = None
        self.started_at = None
        self.stopped_at = None
        self.last_summary = None

    def start(self, session_dir, session_date, session_uid, sample_rate, meta=None):
        with self._lock:
            if self.state != "idle":
                raise StorageError("A recording is already running.", "busy")
            session_dir = Path(session_dir)
            session_dir.mkdir(parents=True, exist_ok=True)
            self._w1 = Wav24Writer(session_dir / STEM_CH1, sample_rate, self.sync_seconds)
            self._w2 = Wav24Writer(session_dir / STEM_CH2, sample_rate, self.sync_seconds)
            self._q = queue.Queue(maxsize=self.queue_blocks)
            self.frames = 0
            self.dropped_frames = 0
            self.write_errors = 0
            self.last_error = None
            self.started_at = time.time()
            self.stopped_at = None
            self.session = {
                "sessionDate": session_date,
                "sessionUid": session_uid,
                "dir": str(session_dir),
                "sampleRate": int(sample_rate),
                "bitDepth": 24,
                "meta": dict(meta or {}),
            }
            self.state = "recording"
            self._thread = threading.Thread(target=self._run, name="bp-stem-writer", daemon=True)
            self._thread.start()
        self._write_manifest(final=False)
        return self.status()

    def feed(self, ch1, ch2, frames):
        """Called from the capture thread with the routed buses (lists of floats; None = silent bus)."""
        q = self._q
        if self.state != "recording" or q is None or frames <= 0:
            return
        try:
            q.put_nowait((ch1, ch2, int(frames)))
        except queue.Full:
            self.dropped_frames += int(frames)

    def _run(self):
        q = self._q
        while True:
            item = q.get()
            if item is None:
                return
            ch1, ch2, n = item
            try:
                self._w1.write(ch1 if ch1 is not None else [0.0] * n)
                self._w2.write(ch2 if ch2 is not None else [0.0] * n)
                self.frames += n
            except Exception as err:  # disk full, device removed, ...
                self.write_errors += 1
                self.last_error = str(err)

    def stop(self, timeout=30.0):
        with self._lock:
            if self.state != "recording":
                return self.last_summary or self.status()
            self.state = "stopping"
        self._q.put(None)
        self._thread.join(timeout)
        for w in (self._w1, self._w2):
            try:
                w.close()
            except Exception as err:
                self.write_errors += 1
                self.last_error = str(err)
        self.stopped_at = time.time()
        self._write_manifest(final=True)
        summary = self.status()
        summary["state"] = "stopped"
        summary["files"] = [
            {"name": STEM_CH1, "bytes": 44 + self._w1.data_bytes, "frames": self._w1.frames, "pcmSha256": self._w1.pcm_sha256},
            {"name": STEM_CH2, "bytes": 44 + self._w2.data_bytes, "frames": self._w2.frames, "pcmSha256": self._w2.pcm_sha256},
        ]
        with self._lock:
            self.state = "idle"
            self._q = None
            self.last_summary = summary
        return summary

    def status(self):
        sess = self.session or {}
        rate = sess.get("sampleRate") or 48000
        return {
            "state": self.state,
            "sessionDate": sess.get("sessionDate"),
            "sessionUid": sess.get("sessionUid"),
            "sampleRate": rate,
            "bitDepth": 24,
            "frames": self.frames,
            "seconds": round(self.frames / rate, 3) if rate else 0,
            "droppedFrames": self.dropped_frames,
            "writeErrors": self.write_errors,
            "lastError": self.last_error,
            "queueDepth": self._q.qsize() if self._q is not None else 0,
            "startedAt": self.started_at,
        }

    def _write_manifest(self, final):
        sess = self.session or {}
        meta = dict(sess.get("meta") or {})
        doc = {
            "schemaVersion": 1,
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
            "frames": self.frames,
            "droppedFrames": self.dropped_frames,
            "writeErrors": self.write_errors,
            "final": bool(final),
        }
        if final and self._w1 is not None and self._w2 is not None:
            doc["pcmSha256"] = {"ch1": self._w1.pcm_sha256, "ch2": self._w2.pcm_sha256}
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
    def __init__(self, root):
        self.set_root(root)

    def set_root(self, root):
        root = normalize_root(root)
        if is_cloud_synced(root):
            raise StorageError(
                "That folder syncs to OneDrive. Raw recordings must stay on this laptop: choose a local folder.",
                "cloud",
            )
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

    def mkdir(self, parts):
        p = self.resolve(parts)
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
        p = self.resolve(parts)
        if not p.parent.is_dir():
            raise StorageError("Folder not found.", "not_found")
        if p.exists() and not p.is_file():
            raise StorageError("A folder with that name exists.", "type_mismatch")
        mode = "r+b" if p.exists() else "w+b"
        with open(p, mode) as f:
            f.seek(max(0, int(offset or 0)))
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
        p = self.resolve(parts)
        if not p.parent.is_dir():
            raise StorageError("Folder not found.", "not_found")
        with open(p, "r+b" if p.exists() else "w+b") as f:
            f.truncate(max(0, int(size or 0)))
        return {"size": max(0, int(size or 0))}

    def copy(self, parts, to_parts):
        src, dst = self.resolve(parts), self.resolve(to_parts)
        if not src.is_file():
            raise StorageError("File not found.", "not_found")
        shutil.copyfile(src, dst)
        return {"size": dst.stat().st_size}

    def move(self, parts, to_parts):
        """Atomic replace (commits a .bpswap write). The data is fsynced before the rename."""
        src, dst = self.resolve(parts), self.resolve(to_parts)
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
        sessions.sort(key=lambda d: d.stat().st_mtime, reverse=True)
        repaired = []
        for d in sessions[:max_sessions]:
            for name in (STEM_CH1, STEM_CH2):
                if repair_wav_header(d / name):
                    repaired.append(str(d / name))
        return repaired


def new_swap_name(name):
    return f"{name}.{uuid.uuid4().hex[:10]}{SWAP_SUFFIX}"
