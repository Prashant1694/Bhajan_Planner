"""Which web pages may connect to the bridge.

The bridge can hear the audio interface and read / write the recordings folder, so a random website the
operator happens to visit must not reach it. Pages on this laptop (localhost) are allowed; any other
origin (the deployed studio site) needs one explicit "Allow" on the laptop, which is remembered.
Connections without an Origin header are local programs (tests, scripts), not web pages.
"""
import threading
from urllib.parse import urlsplit

LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}


def normalize_origin(origin):
    raw = str(origin or "").strip()
    if not raw or raw.lower() == "null":
        return raw.lower()
    parts = urlsplit(raw)
    scheme = (parts.scheme or "").lower()
    host = (parts.hostname or "").lower()
    if not scheme or not host:
        return raw.lower()
    default_port = {"http": 80, "https": 443}.get(scheme)
    port = parts.port
    netloc = host if (port is None or port == default_port) else f"{host}:{port}"
    if ":" in host and not netloc.startswith("["):
        netloc = f"[{host}]" + (f":{port}" if port and port != default_port else "")
    return f"{scheme}://{netloc}"


def is_local_origin(origin):
    host = (urlsplit(str(origin or "")).hostname or "").lower()
    return host in LOCAL_HOSTS or host.endswith(".localhost")


class OriginPolicy:
    def __init__(self, allowed=(), config=None, save=None, prompt=None):
        self.cli_allowed = {normalize_origin(o) for o in allowed if o}
        self.config = config if isinstance(config, dict) else {}
        self.save = save
        self.prompt = prompt
        self.denied = set()
        self._lock = threading.Lock()

    def _remembered(self, origin):
        stored = self.config.get("allowedOrigins") or []
        return origin in self.cli_allowed or origin in {normalize_origin(o) for o in stored}

    def check(self, origin):
        """True if the connection may proceed. May block on the laptop prompt (call off the event loop)."""
        if origin is None or str(origin).strip() == "":
            return True
        o = normalize_origin(origin)
        if o == "null":
            return False
        if is_local_origin(o) or self._remembered(o):
            return True
        if o in self.denied or self.prompt is None:
            return False
        with self._lock:  # one dialog at a time; a second tab waits for the first answer
            if self._remembered(o):
                return True
            if o in self.denied:
                return False
            try:
                ok = bool(self.prompt(o))
            except Exception:
                ok = False
            if ok:
                stored = list(self.config.get("allowedOrigins") or [])
                stored.append(o)
                self.config["allowedOrigins"] = sorted(set(stored))
                if self.save:
                    try:
                        self.save(self.config)
                    except Exception:
                        pass
            else:
                self.denied.add(o)
            return ok


def tk_allow_prompt(origin):
    """Native yes/no dialog on the laptop (runs in a worker thread)."""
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
            "Only allow your own Bhajan Planner site.",
            parent=root,
        )
    finally:
        root.destroy()


def tk_choose_folder(initial_dir):
    """Native folder picker on the laptop. Returns the chosen path or None."""
    import tkinter as tk
    from tkinter import filedialog

    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
        chosen = filedialog.askdirectory(
            title="Choose where Bhajan Planner saves recordings (a local folder, not OneDrive)",
            initialdir=str(initial_dir or ""),
            mustexist=False,
            parent=root,
        )
        return chosen or None
    finally:
        root.destroy()
