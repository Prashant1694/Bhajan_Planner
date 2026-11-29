"""Which web pages may connect to the bridge.

The bridge can hear the audio interface and read / write the recordings folder, so a random website the
operator happens to visit must not reach it. Pages on this laptop (localhost) are allowed; any other
origin (the deployed studio site) needs one explicit "Allow" on the laptop, which is remembered.
Connections without an Origin header are local programs (tests, scripts), not web pages.

A page that is not allowed cannot use the laptop prompt against the bridge (audit P2.9):
- known origins are decided at once, on the event loop (`decide`), with no thread and no dialog;
- the dialog has a thread of its own (never the pool that recording and storage use), shows one site at
  a time, and a second site is refused while it is open instead of queueing;
- at most PROMPT_LIMIT dialogs in PROMPT_WINDOW_S; past that, unknown sites are refused without asking;
- "No" is the default button, so a stray Enter refuses; a refusal holds for the rest of the run.
"""
import asyncio
import concurrent.futures
import threading
import time
from urllib.parse import urlsplit

LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
PROMPT_LIMIT = 3
PROMPT_WINDOW_S = 10 * 60


def normalize_origin(origin):
    raw = str(origin or "").strip()
    if not raw or raw.lower() == "null":
        return raw.lower()
    try:
        parts = urlsplit(raw)
        scheme = (parts.scheme or "").lower()
        host = (parts.hostname or "").lower()
        port = parts.port
    except ValueError:
        return raw.lower()  # not a URL ("http://[::1", a port that is no number): matches nothing allowed
    if not scheme or not host:
        return raw.lower()
    default_port = {"http": 80, "https": 443}.get(scheme)
    netloc = host if (port is None or port == default_port) else f"{host}:{port}"
    if ":" in host and not netloc.startswith("["):
        netloc = f"[{host}]" + (f":{port}" if port and port != default_port else "")
    return f"{scheme}://{netloc}"


def is_local_origin(origin):
    try:
        host = (urlsplit(str(origin or "")).hostname or "").lower()
    except ValueError:
        return False
    return host in LOCAL_HOSTS or host.endswith(".localhost")


def _done(value):
    fut = concurrent.futures.Future()
    fut.set_result(value)
    return fut


class OriginPolicy:
    def __init__(self, allowed=(), config=None, save=None, prompt=None, clock=time.monotonic):
        self.cli_allowed = {normalize_origin(o) for o in allowed if o}
        self.config = config if isinstance(config, dict) else {}
        self.save = save
        self.prompt = prompt
        self.denied = set()
        self._lock = threading.Lock()
        self._clock = clock
        self._pending = {}  # origin -> Future of the open dialog's answer
        self._prompt_times = []
        self._executor = None  # one thread for every dialog, made when the first one is needed

    def _remembered(self, origin):
        stored = self.config.get("allowedOrigins") or []
        return origin in self.cli_allowed or origin in {normalize_origin(o) for o in stored}

    def decide(self, origin):
        """'allow', 'deny' or 'ask' for this Origin header, at once (safe on the event loop)."""
        if origin is None or str(origin).strip() == "":
            return "allow"
        o = normalize_origin(origin)
        if o == "null":
            return "deny"
        if is_local_origin(o) or self._remembered(o):
            return "allow"
        if o in self.denied or self.prompt is None:
            return "deny"
        return "ask"

    def _ask(self, o):
        """A Future with the laptop's answer for `o`, or None when it is refused without asking."""
        with self._lock:
            if self._remembered(o):
                return _done(True)
            if o in self.denied:
                return _done(False)
            pending = self._pending.get(o)
            if pending is not None:
                return pending  # another tab of the same site waits for the same answer
            if self._pending:
                return None  # the dialog is open for another site: refuse, never queue
            now = self._clock()
            self._prompt_times = [t for t in self._prompt_times if now - t < PROMPT_WINDOW_S]
            if len(self._prompt_times) >= PROMPT_LIMIT:
                return None
            self._prompt_times.append(now)
            if self._executor is None:
                self._executor = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="bp-origin-prompt")
            pending = self._executor.submit(self._prompt_once, o)
            self._pending[o] = pending
            return pending

    def _prompt_once(self, o):
        try:
            ok = bool(self.prompt(o))
        except Exception:
            ok = False
        with self._lock:
            self._pending.pop(o, None)
            if ok:
                stored = list(self.config.get("allowedOrigins") or [])
                stored.append(o)
                self.config["allowedOrigins"] = sorted(set(stored))
            else:
                self.denied.add(o)
        if ok and self.save:
            try:
                self.save(self.config)
            except Exception:
                pass
        return ok

    def check(self, origin):
        """True if the connection may proceed. May wait for the laptop's answer (not for the event loop)."""
        verdict = self.decide(origin)
        if verdict != "ask":
            return verdict == "allow"
        pending = self._ask(normalize_origin(origin))
        if pending is None:
            return False
        try:
            return bool(pending.result())
        except Exception:
            return False

    async def check_async(self, origin):
        """check() for the event loop: known origins at once; an unknown one waits for the dialog without
        holding a thread."""
        verdict = self.decide(origin)
        if verdict != "ask":
            return verdict == "allow"
        pending = self._ask(normalize_origin(origin))
        if pending is None:
            return False
        try:
            return bool(await asyncio.wrap_future(pending))
        except Exception:
            return False


def tk_allow_prompt(origin):
    """Native yes/no dialog on the laptop (runs on the policy's prompt thread). "No" is the default."""
    import tkinter as tk
    from tkinter import messagebox

    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
        return messagebox.askyesno(
            "Bhajan Planner Audio Bridge",
            f"Allow {origin} to use this laptop's audio bridge?\n\n"
            "It will hear the audio interface and can read and save recordings in the BhajanPlanner folder.\n\n"
            "Only allow your own Bhajan Planner site. If you did not just open it, choose No.",
            icon=messagebox.WARNING,
            default=messagebox.NO,
            parent=root,
        )
    finally:
        root.destroy()


def _tk_folder_dialog(title, initial_dir):
    import tkinter as tk
    from tkinter import filedialog

    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
        chosen = filedialog.askdirectory(title=title, initialdir=str(initial_dir or ""), mustexist=False, parent=root)
        return chosen or None
    finally:
        root.destroy()


def tk_choose_folder(initial_dir):
    """Native folder picker for the recordings folder. Returns the chosen path or None."""
    return _tk_folder_dialog("Choose where Bhajan Planner saves recordings (a local folder, not OneDrive)", initial_dir)


def tk_choose_vst3_folder(initial_dir):
    """Native folder picker for VST3 plugins: a dialog of its own, so it is never mistaken for the
    recordings one (a plugin folder must not overlap the recordings folder)."""
    return _tk_folder_dialog("Choose a folder that holds VST3 plugins (not the recordings folder)", initial_dir)
