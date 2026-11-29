"""VST3 hosting for the DAW: finds plugins on this computer and runs each one in a worker process.

The studio's mix engine sends the audio that reaches a VST3 slot here, in chunks, and gets it back
processed (see docs/bridge-protocol.md, "VST3"). Each plugin lives in its own process (vst3_worker.py), so
a plugin that crashes or hangs cannot disturb the bridge or a recording.

Only `.vst3` plugins inside the standard VST3 folders, or folders the user added on this computer, are
loaded: a web page cannot point the bridge at an arbitrary file.
"""

import importlib.util
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

from .vst3_worker import BUILTIN_PREFIX, read_frame, write_frame

MAX_SESSIONS = 8
IDLE_SECONDS = 300.0
LOAD_TIMEOUT = 60.0
PROCESS_TIMEOUT = 120.0
EDITOR_TIMEOUT = 2 * 60 * 60.0
MAX_CHUNK_BYTES = 64 * 1024 * 1024


class Vst3Error(Exception):
    def __init__(self, message, code="vst3"):
        super().__init__(message)
        self.code = code


def default_search_dirs(env=None, platform=None):
    """The folders the VST3 standard says plugins are installed in."""
    env = os.environ if env is None else env
    platform = platform or sys.platform
    dirs = []
    if platform.startswith("win"):
        common = env.get("CommonProgramFiles") or r"C:\Program Files\Common Files"
        dirs.append(Path(common) / "VST3")
        local = env.get("LOCALAPPDATA")
        if local:
            dirs.append(Path(local) / "Programs" / "Common" / "VST3")
    elif platform == "darwin":
        dirs += [Path("/Library/Audio/Plug-Ins/VST3"), Path.home() / "Library/Audio/Plug-Ins/VST3"]
    else:
        dirs += [Path("/usr/lib/vst3"), Path("/usr/local/lib/vst3"), Path.home() / ".vst3"]
    return dirs


def scan(dirs, limit=2000):
    """Every `.vst3` plugin (a file, or a bundle folder) under the given folders: [{path, name}]."""
    found = []
    seen = set()
    for base in dirs:
        base = Path(base)
        if not base.is_dir():
            continue
        for root, subdirs, files in os.walk(base):
            for name in list(subdirs):
                if name.lower().endswith(".vst3"):
                    subdirs.remove(name)  # a bundle: it is the plugin, do not look inside
                    files.append(name)
            for name in files:
                if not name.lower().endswith(".vst3"):
                    continue
                full = str(Path(root) / name)
                key = os.path.normcase(full)
                if key in seen:
                    continue
                seen.add(key)
                found.append({"path": full, "name": name[:-5]})
                if len(found) >= limit:
                    return sorted(found, key=lambda p: p["name"].lower())
    return sorted(found, key=lambda p: p["name"].lower())


def is_allowed(path, dirs):
    """True for a `.vst3` path that really is inside one of the allowed folders."""
    try:
        target = Path(path).resolve()
    except Exception:
        return False
    if target.suffix.lower() != ".vst3" or not target.exists():
        return False
    for base in dirs:
        try:
            target.relative_to(Path(base).resolve())
            return True
        except Exception:
            continue
    return False


def _norm(path):
    return os.path.normcase(os.path.realpath(str(path)))


def overlaps(a, b):
    """True when one folder is the other or inside it."""
    try:
        x, y = _norm(a), _norm(b)
    except Exception:
        return True
    return x == y or x.startswith(y.rstrip(os.sep) + os.sep) or y.startswith(x.rstrip(os.sep) + os.sep)


def availability():
    if importlib.util.find_spec("pedalboard") is None:
        return {"available": False, "reason": "The 'pedalboard' package is not installed (pip install pedalboard)."}
    return {"available": True, "reason": ""}


def default_worker_command():
    return [sys.executable, "-u", str(Path(__file__).with_name("vst3_worker.py"))]


class Vst3Session:
    """A worker process holding one plugin. Calls are serialised; a timeout or a crash ends the session."""

    def __init__(self, command, env=None):
        self._lock = threading.Lock()
        self.last_used = time.monotonic()
        self.info = {}
        try:
            self._proc = subprocess.Popen(
                command,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                env=env,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0,
            )
        except Exception as err:
            raise Vst3Error(f"Could not start the plugin host process: {err}", "host") from err

    @property
    def alive(self):
        return self._proc.poll() is None

    def request(self, msg, data=b"", timeout=PROCESS_TIMEOUT):
        with self._lock:
            if not self.alive:
                raise Vst3Error("The plugin host process is not running (the plugin may have crashed).", "crashed")
            self.last_used = time.monotonic()
            timed_out = []

            def kill():
                timed_out.append(True)
                self.kill()

            timer = threading.Timer(timeout, kill)
            timer.daemon = True
            timer.start()
            try:
                write_frame(self._proc.stdin, msg, data)
                frame = read_frame(self._proc.stdout)
            except Exception:
                frame = None
            finally:
                timer.cancel()
            if frame is None:
                self.kill()
                if timed_out:
                    raise Vst3Error("The plugin did not answer in time and was stopped.", "timeout")
                raise Vst3Error("The plugin crashed.", "crashed")
            reply, payload = frame
            if not reply.get("ok"):
                raise Vst3Error(str(reply.get("error") or "The plugin reported an error."), "plugin")
            self.last_used = time.monotonic()
            return reply, payload

    def kill(self):
        try:
            self._proc.kill()
            # Wait for the exit so `alive` is false as soon as kill() returns (on Linux the
            # process is reaped a moment after the signal).
            self._proc.wait(timeout=2)
        except Exception:
            pass

    def close(self):
        if self.alive:
            try:
                with self._lock:
                    write_frame(self._proc.stdin, {"cmd": "quit"})
                self._proc.wait(timeout=2)
            except Exception:
                pass
        self.kill()
        try:
            self._proc.wait(timeout=5)
        except Exception:
            pass
        for pipe in (self._proc.stdin, self._proc.stdout):
            try:
                pipe.close()
            except Exception:
                pass


class Vst3Host:
    def __init__(
        self,
        extra_dirs=None,
        worker_command=None,
        search_dirs=None,
        allow_builtin=False,
        clock=time.monotonic,
        forbidden_roots=None,
    ):
        self._standard = list(search_dirs) if search_dirs is not None else default_search_dirs()
        self._extra = [Path(d) for d in (extra_dirs or [])]
        self._command = list(worker_command or default_worker_command())
        self._allow_builtin = bool(allow_builtin)
        self._sessions = {}
        self._lock = threading.Lock()
        self._next = 1
        self._clock = clock
        # Folders plugins never come from: the recordings folder, which web pages can write to (audit P2.9).
        self._forbidden_roots = forbidden_roots or (lambda: [])

    # ---- folders and discovery -------------------------------------------------------------------------

    def _forbidden(self):
        try:
            return [Path(r) for r in (self._forbidden_roots() or []) if r]
        except Exception:
            return []

    def dirs(self):
        """The folders plugins are loaded from: an added folder that overlaps the recordings folder (say,
        after the recordings folder moved) is left out."""
        forbidden = self._forbidden()
        return self._standard + [d for d in self._extra if not any(overlaps(d, f) for f in forbidden)]

    def overlaps_plugin_folder(self, path):
        return any(overlaps(path, d) for d in self._standard + self._extra)

    def add_dir(self, path):
        folder = Path(path).resolve()
        if not folder.is_dir():
            raise Vst3Error("That folder does not exist.", "invalid")
        if any(overlaps(folder, f) for f in self._forbidden()):
            raise Vst3Error(
                "That folder is (or holds, or is inside) the recordings folder. Plugins must come from a folder of their own.",
                "forbidden",
            )
        if all(os.path.normcase(str(folder)) != os.path.normcase(str(Path(d).resolve())) for d in self._standard + self._extra):
            self._extra.append(folder)
        return [str(d) for d in self._extra]

    def status(self):
        info = availability()
        info["folders"] = [str(d) for d in self.dirs()]
        info["sessions"] = len(self._sessions)
        return info

    def scan(self):
        return scan(self.dirs())

    def _check(self, path):
        info = availability()
        if not info["available"]:
            raise Vst3Error(info["reason"], "unavailable")
        path = str(path or "")
        if self._allow_builtin and path.startswith(BUILTIN_PREFIX):
            return path
        if not is_allowed(path, self.dirs()):
            raise Vst3Error("That plugin is not in a VST3 folder this bridge is allowed to load from.", "forbidden")
        if any(overlaps(path, f) for f in self._forbidden()):
            raise Vst3Error("Plugins are never loaded from the recordings folder.", "forbidden")
        return str(Path(path).resolve())

    # ---- sessions --------------------------------------------------------------------------------------

    def _spawn(self, path, state=None, params=None, sample_rate=48000, channels=2, plugin_name=None):
        env = dict(os.environ)
        if self._allow_builtin:
            env["BP_VST3_ALLOW_BUILTIN"] = "1"
        session = Vst3Session(self._command, env=env)
        try:
            reply, _ = session.request(
                {
                    "cmd": "load",
                    "path": path,
                    "pluginName": plugin_name,
                    "state": state or "",
                    "params": params if isinstance(params, dict) else {},
                    "sampleRate": float(sample_rate or 48000),
                    "channels": 1 if int(channels or 2) == 1 else 2,
                },
                timeout=LOAD_TIMEOUT,
            )
        except Exception:
            session.close()
            raise
        session.info = reply.get("plugin") or {}
        session.channels = 1 if int(channels or 2) == 1 else 2
        return session

    def reap(self):
        """Closes sessions nobody has used for a while (a page that went away) and ones that died."""
        now = self._clock()
        with self._lock:
            stale = [sid for sid, s in self._sessions.items() if not s.alive or now - s.last_used > IDLE_SECONDS]
            gone = [self._sessions.pop(sid) for sid in stale]
        for s in gone:
            s.close()

    def open(self, path, state=None, params=None, sample_rate=48000, channels=2, plugin_name=None):
        path = self._check(path)
        self.reap()
        with self._lock:
            if len(self._sessions) >= MAX_SESSIONS:
                raise Vst3Error("Too many plugins are open at once. Close some and try again.", "busy")
        session = self._spawn(path, state, params, sample_rate, channels, plugin_name)
        with self._lock:
            sid = f"vst-{self._next}"
            self._next += 1
            self._sessions[sid] = session
        return {"session": sid, "plugin": session.info}

    def _get(self, sid):
        session = self._sessions.get(str(sid))
        if session is None:
            raise Vst3Error("That plugin session is not open.", "closed")
        return session

    def process(self, sid, data, last=False):
        session = self._get(sid)
        frame_bytes = 4 * session.channels
        if len(data) > MAX_CHUNK_BYTES or len(data) % frame_bytes:
            raise Vst3Error("Audio chunk has the wrong size.", "invalid")
        try:
            _, out = session.request({"cmd": "process", "last": bool(last)}, data)
        except Vst3Error as err:
            if err.code in ("crashed", "timeout"):
                self.close(sid)
            raise
        return out

    def close(self, sid):
        with self._lock:
            session = self._sessions.pop(str(sid), None)
        if session is not None:
            session.close()
        return {"closed": session is not None}

    def close_all(self):
        with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
        for s in sessions:
            s.close()

    # ---- one-off calls ---------------------------------------------------------------------------------

    def describe(self, path, state=None, params=None, plugin_name=None):
        session = self._spawn(self._check(path), state, params, plugin_name=plugin_name)
        try:
            return session.info
        finally:
            session.close()

    def editor(self, path, state=None, params=None, plugin_name=None):
        """Opens the plugin's own window on this computer; returns its settings when the window is closed."""
        session = self._spawn(self._check(path), state, params, plugin_name=plugin_name)
        try:
            reply, _ = session.request({"cmd": "editor"}, timeout=EDITOR_TIMEOUT)
            return reply.get("plugin") or {}
        finally:
            session.close()
