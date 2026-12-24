"""Start, stop and set up the audio bridge without a terminal.

A web page cannot start a program, so the bridge stays a program on the studio laptop (it needs the audio
interface and the recordings drive). This module is the launcher around it:

  bridge_launcher.pyw start | stop | restart | status   (also what the Start-menu entries run)
  bridge_launcher.pyw bhajan-bridge://start             (the studio's "Start bridge" button opens this link)
  bridge_launcher.pyw install [--autostart] | uninstall (one-time setup, per Windows user, no admin rights;
                                                         --no-shortcuts: the installer makes the menu itself)

Only one bridge runs: "start" does nothing when one already answers. The bridge runs hidden (pythonw) and
writes its output to %LOCALAPPDATA%\\BhajanPlanner\\logs. "stop" asks the bridge to stop, which it refuses
while it records stems or renders a plugin, and which it accepts only from programs on this laptop.

A link can only *start* the bridge: any web site can open a bhajan-bridge: link (Chrome asks first), so
links never stop, restart or configure anything, and nothing from the link reaches a command line.
"""

import base64
import json
import os
import socket
import struct
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from .storage import ROOT_NAME, load_config, save_config

PROTOCOL = "bhajan-bridge"
LINK_ACTIONS = ("start",)
CLI_ACTIONS = ("start", "stop", "restart", "status", "install", "uninstall")
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 17940
SCRIPTS_DIR = Path(__file__).resolve().parent.parent
BRIDGE_SCRIPT = SCRIPTS_DIR / "local_asio_bridge.py"
LAUNCHER_SCRIPT = SCRIPTS_DIR / "bridge_launcher.pyw"
KEEP_LOGS = 10
RUN_VALUE = "BhajanPlannerAudioBridge"
MENU_FOLDER = "Bhajan Planner"
APP_NAME = "Bhajan Planner Audio Bridge"

# Windows process flags: no console, own process group, outlive the launcher (and the browser that opened
# the link: break away from its job object when allowed).
DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_BREAKAWAY_FROM_JOB = 0x01000000


# ---------------------------------------------------------------------------------------------------
# Links and paths
# ---------------------------------------------------------------------------------------------------
def parse_link(url):
    """The action of a bhajan-bridge: link, or None. Only "start" is accepted; anything else is ignored."""
    try:
        parts = urlsplit(str(url or "").strip())
    except ValueError:
        return None
    if parts.scheme.lower() != PROTOCOL or parts.query or parts.fragment:
        return None
    word = (parts.netloc + parts.path).strip("/").lower()
    return word if word in LINK_ACTIONS else None


def windowless_python(executable=None):
    """pythonw.exe next to the running interpreter (no console window), else the interpreter itself."""
    exe = Path(executable or sys.executable)
    if exe.name.lower() == "pythonw.exe":
        return exe
    cand = exe.with_name("pythonw.exe")
    return cand if cand.exists() else exe


def console_python(executable=None):
    exe = Path(executable or sys.executable)
    cand = exe.with_name("python.exe")
    return cand if exe.name.lower() == "pythonw.exe" and cand.exists() else exe


def logs_dir(env=None):
    env = os.environ if env is None else env
    base = env.get("LOCALAPPDATA") or os.path.join(str(Path.home()), ".local", "share")
    return Path(base) / ROOT_NAME / "logs"


def new_log_path(env=None, now=None):
    folder = logs_dir(env)
    folder.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(now))
    logs = sorted(folder.glob("bridge-*.log"))
    for old in logs[: max(0, len(logs) - (KEEP_LOGS - 1))]:
        try:
            old.unlink()
        except OSError:
            pass
    return folder / f"bridge-{stamp}.log"


def launcher_settings(cfg=None):
    """{port, args} from the bridge config's "launcher" entry (written by install)."""
    cfg = load_config() if cfg is None else cfg
    raw = cfg.get("launcher") if isinstance(cfg.get("launcher"), dict) else {}
    args = [a for a in (raw.get("args") or []) if isinstance(a, str)]
    try:
        port = int(raw.get("port") or DEFAULT_PORT)
    except (TypeError, ValueError):
        port = DEFAULT_PORT
    return {"port": port, "args": args, "autostart": bool(raw.get("autostart"))}


def bridge_command(port=DEFAULT_PORT, args=(), executable=None):
    cmd = [str(windowless_python(executable)), "-u", str(BRIDGE_SCRIPT)]
    extra = list(args)
    if port != DEFAULT_PORT and "--port" not in extra:
        extra += ["--port", str(port)]
    return cmd + extra


# ---------------------------------------------------------------------------------------------------
# Talking to a running bridge (a minimal WebSocket client: no Origin header, so the bridge knows a local
# program is asking)
# ---------------------------------------------------------------------------------------------------
class _Ws:
    def __init__(self, sock, buffered=b""):
        self.sock = sock
        self.buf = bytearray(buffered)

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("The bridge closed the connection.")
            self.buf += chunk
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def recv_text(self):
        while True:
            b0, b1 = self._read(2)
            n = b1 & 0x7F
            if n == 126:
                n = struct.unpack("!H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack("!Q", self._read(8))[0]
            if b1 & 0x80:
                mask = self._read(4)
                data = bytes(b ^ mask[i % 4] for i, b in enumerate(self._read(n)))
            else:
                data = self._read(n)
            opcode = b0 & 0x0F
            if opcode == 0x1:
                return data.decode("utf-8")
            if opcode == 0x8:
                raise ConnectionError("The bridge closed the connection.")
            # binary or control frames: not for us

    def send_text(self, text):
        payload = text.encode("utf-8")
        mask = os.urandom(4)
        n = len(payload)
        hdr = bytearray([0x81])
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126)
            hdr += struct.pack("!H", n)
        else:
            hdr.append(0x80 | 127)
            hdr += struct.pack("!Q", n)
        self.sock.sendall(bytes(hdr) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


def _connect(host, port, timeout):
    sock = socket.create_connection((host, port), timeout=timeout)
    try:
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        sock.sendall(
            (
                f"GET /?mode=storage HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
            ).encode("ascii")
        )
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = sock.recv(4096)
            if not chunk:
                raise ConnectionError("no answer")
            head += chunk
            if len(head) > 16384:
                raise ConnectionError("not a WebSocket server")
        status, rest = head.split(b"\r\n\r\n", 1)
        if b" 101 " not in status.split(b"\r\n", 1)[0] + b" ":
            raise ConnectionError(status.split(b"\r\n", 1)[0].decode("latin-1"))
        return _Ws(sock, rest)
    except Exception:
        sock.close()
        raise


def port_in_use(host=DEFAULT_HOST, port=DEFAULT_PORT, timeout=0.5):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def bridge_status(host=DEFAULT_HOST, port=DEFAULT_PORT, timeout=2.0):
    """{running, ...}: running is True only when the Bhajan Planner bridge answers on the port."""
    try:
        ws = _connect(host, port, timeout)
    except Exception:
        if port_in_use(host, port):
            return {"running": False, "portBusy": True}
        return {"running": False}
    try:
        info = json.loads(ws.recv_text())
    except Exception:
        return {"running": False, "portBusy": True}
    finally:
        ws.close()
    if not isinstance(info, dict) or info.get("type") != "storage-info":
        return {"running": False, "portBusy": True}
    rec = info.get("recording") if isinstance(info.get("recording"), dict) else {}
    storage = info.get("storage") if isinstance(info.get("storage"), dict) else {}
    return {
        "running": True,
        "bridgeVersion": info.get("bridgeVersion"),
        "protocolVersion": info.get("protocolVersion"),
        "recording": rec.get("state", "idle"),
        "captureOpen": bool(info.get("captureOpen")),
        "recordingsFolder": storage.get("path"),
        "capabilities": list(info.get("capabilities") or []),
    }


def request_shutdown(host=DEFAULT_HOST, port=DEFAULT_PORT, timeout=5.0):
    ws = _connect(host, port, timeout)
    try:
        ws.recv_text()  # storage-info
        ws.send_text(json.dumps({"type": "req", "id": 1, "op": "shutdown"}))
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            msg = json.loads(ws.recv_text())
            if isinstance(msg, dict) and msg.get("type") == "res" and msg.get("id") == 1:
                return msg
        raise TimeoutError("The bridge did not answer the stop request.")
    finally:
        ws.close()


# ---------------------------------------------------------------------------------------------------
# start / stop / restart
# ---------------------------------------------------------------------------------------------------
def _wait(pred, seconds, step=0.25):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(step)
    return pred()


def start(host=DEFAULT_HOST, port=None, args=None, wait=25.0, executable=None, env=None):
    settings = launcher_settings()
    port = settings["port"] if port is None else int(port)
    args = settings["args"] if args is None else list(args)
    st = bridge_status(host, port)
    if st["running"]:
        return dict(st, ok=True, already=True, message="The audio bridge is already running.")
    if st.get("portBusy"):
        return {"ok": False, "running": False, "message": f"Another program is using port {port}; the bridge cannot start."}
    log_path = new_log_path(env)
    cmd = bridge_command(port, args, executable)
    flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0
    with open(log_path, "ab") as log:
        log.write(f"[launcher] {time.strftime('%Y-%m-%d %H:%M:%S')} starting: {' '.join(cmd)}\n".encode("utf-8"))
        log.flush()
        popen = dict(cwd=str(SCRIPTS_DIR.parent), stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, close_fds=True)
        try:
            proc = subprocess.Popen(cmd, creationflags=flags | (CREATE_BREAKAWAY_FROM_JOB if flags else 0), **popen)
        except OSError:
            proc = subprocess.Popen(cmd, creationflags=flags, **popen)  # the job does not allow breaking away
    up = _wait(lambda: proc.poll() is not None or bridge_status(host, port, timeout=0.5)["running"], wait)
    if proc.poll() is not None:
        return {"ok": False, "running": False, "log": str(log_path), "message": f"The bridge stopped at start-up (exit code {proc.returncode}). Its log: {log_path}"}
    if not up:
        return {"ok": False, "running": False, "pid": proc.pid, "log": str(log_path), "message": f"The bridge did not answer within {wait:g} s. Its log: {log_path}"}
    st = bridge_status(host, port)
    return dict(st, ok=True, already=False, pid=proc.pid, log=str(log_path), message="The audio bridge is running.")


def stop(host=DEFAULT_HOST, port=None, wait=15.0):
    port = launcher_settings()["port"] if port is None else int(port)
    if not bridge_status(host, port)["running"]:
        return {"ok": True, "wasRunning": False, "message": "The audio bridge is not running."}
    try:
        res = request_shutdown(host, port)
    except Exception as err:
        return {"ok": False, "message": f"Could not ask the bridge to stop: {err}"}
    if not res.get("ok"):
        return {"ok": False, "refused": True, "code": res.get("code"), "message": res.get("error") or "The bridge refused to stop."}
    if not _wait(lambda: not port_in_use(host, port), wait):
        return {"ok": False, "message": "The bridge was asked to stop but is still answering."}
    return {"ok": True, "wasRunning": True, "message": "The audio bridge has stopped."}


def restart(host=DEFAULT_HOST, port=None, **kw):
    res = stop(host, port)
    if not res["ok"]:
        return res
    return start(host, port, **kw)


# ---------------------------------------------------------------------------------------------------
# One-time setup (current Windows user only: HKEY_CURRENT_USER and the user's Start menu)
# ---------------------------------------------------------------------------------------------------
def link_command(executable=None):
    return f'"{windowless_python(executable)}" "{LAUNCHER_SCRIPT}" "%1"'


def action_command(action, executable=None):
    return f'"{windowless_python(executable)}" "{LAUNCHER_SCRIPT}" {action}'


class WinRegistry:
    """The few registry operations setup needs (a fake stands in for it in the tests)."""

    def __init__(self):
        import winreg

        self.winreg = winreg

    def set(self, path, name, value):
        with self.winreg.CreateKey(self.winreg.HKEY_CURRENT_USER, path) as key:
            self.winreg.SetValueEx(key, name, 0, self.winreg.REG_SZ, value)

    def delete_value(self, path, name):
        try:
            with self.winreg.OpenKey(self.winreg.HKEY_CURRENT_USER, path, 0, self.winreg.KEY_SET_VALUE) as key:
                self.winreg.DeleteValue(key, name)
        except OSError:
            pass

    def delete_tree(self, path):
        try:
            with self.winreg.OpenKey(self.winreg.HKEY_CURRENT_USER, path, 0, self.winreg.KEY_ALL_ACCESS) as key:
                while True:
                    try:
                        sub = self.winreg.EnumKey(key, 0)
                    except OSError:
                        break
                    self.delete_tree(f"{path}\\{sub}")
            self.winreg.DeleteKey(self.winreg.HKEY_CURRENT_USER, path)
        except OSError:
            pass


CLASS_KEY = rf"Software\Classes\{PROTOCOL}"
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"


def start_menu_dir(env=None):
    env = os.environ if env is None else env
    base = env.get("APPDATA") or str(Path.home())
    return Path(base) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / MENU_FOLDER


def make_shortcut(path, target, arguments="", description="", workdir=""):
    """A .lnk through Windows' own shell object; the values travel in environment variables, never in the
    script text."""
    env = dict(os.environ, BP_LNK=str(path), BP_TARGET=str(target), BP_ARGS=str(arguments), BP_DESC=str(description), BP_DIR=str(workdir))
    script = (
        "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:BP_LNK); $s.TargetPath = $env:BP_TARGET; "
        "$s.Arguments = $env:BP_ARGS; $s.Description = $env:BP_DESC; if ($env:BP_DIR) { $s.WorkingDirectory = $env:BP_DIR }; $s.Save()"
    )
    subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], env=env, check=True, capture_output=True, timeout=60)


def install(autostart=False, allow_origins=(), registry=None, shortcut=make_shortcut, env=None, executable=None):
    reg = registry or WinRegistry()
    pyw = str(windowless_python(executable))
    reg.set(CLASS_KEY, "", "URL:Bhajan Planner Audio Bridge")
    reg.set(CLASS_KEY, "URL Protocol", "")
    reg.set(CLASS_KEY + r"\DefaultIcon", "", f'"{pyw}",0')
    reg.set(CLASS_KEY + r"\shell\open", "FriendlyAppName", APP_NAME)  # Chrome asks to open this name, not "Python"
    reg.set(CLASS_KEY + r"\shell\open\command", "", link_command(executable))
    if autostart:
        # quiet: no dialog at every sign-in (failures are in the log)
        reg.set(RUN_KEY, RUN_VALUE, action_command("start", executable) + " --quiet")
    else:
        reg.delete_value(RUN_KEY, RUN_VALUE)

    menu = start_menu_dir(env)
    made = []
    if shortcut is not None:
        menu.mkdir(parents=True, exist_ok=True)
        entries = [
            ("Start audio bridge", "start", "Start the Bhajan Planner audio bridge (does nothing if it is already running)"),
            ("Stop audio bridge", "stop", "Stop the audio bridge (refused while it records)"),
            ("Restart audio bridge", "restart", "Restart the audio bridge, e.g. after an update"),
            ("Audio bridge status", "status", "Is the audio bridge running?"),
        ]
        for title, action, desc in entries:
            lnk = menu / f"{title}.lnk"
            shortcut(lnk, pyw, f'"{LAUNCHER_SCRIPT}" {action}', desc, str(SCRIPTS_DIR.parent))
            made.append(str(lnk))
        lnk = menu / "Audio bridge logs.lnk"
        shortcut(lnk, os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "explorer.exe"), f'"{logs_dir(env)}"', "The audio bridge's log files", "")
        made.append(str(lnk))
        logs_dir(env).mkdir(parents=True, exist_ok=True)

    cfg = load_config()
    current = launcher_settings(cfg)
    args = list(current["args"])
    for origin in allow_origins or ():
        if origin and origin not in args:
            args += ["--allow-origin", origin]
    cfg["launcher"] = {"port": current["port"], "args": args, "autostart": bool(autostart), "scripts": str(SCRIPTS_DIR)}
    save_config(cfg)
    return {
        "ok": True,
        "link": f"{PROTOCOL}://start",
        "linkCommand": link_command(executable),
        "autostart": bool(autostart),
        "shortcuts": made,
        "args": args,
        "message": "Set up: the studio's Start bridge button works"
        + (", and the bridge starts when you sign in to Windows." if autostart else "."),
    }


def uninstall(registry=None, env=None):
    reg = registry or WinRegistry()
    reg.delete_tree(CLASS_KEY)
    reg.delete_value(RUN_KEY, RUN_VALUE)
    menu = start_menu_dir(env)
    removed = []
    if menu.is_dir():
        for lnk in menu.glob("*.lnk"):
            try:
                lnk.unlink()
                removed.append(str(lnk))
            except OSError:
                pass
        try:
            menu.rmdir()
        except OSError:
            pass
    cfg = load_config()
    if isinstance(cfg.get("launcher"), dict):
        cfg["launcher"]["autostart"] = False
        save_config(cfg)
    return {"ok": True, "removed": removed, "message": "Removed the Start bridge link, the Start-menu entries and the start at sign-in."}


# ---------------------------------------------------------------------------------------------------
# Command line
# ---------------------------------------------------------------------------------------------------
def _show(result, title="Bhajan Planner audio bridge"):
    """Without a console (pythonw: Start menu, the studio's link) a small dialog tells the outcome."""
    try:
        import tkinter as tk
        from tkinter import messagebox

        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        (messagebox.showinfo if result.get("ok") else messagebox.showwarning)(title, result.get("message", ""), parent=root)
        root.destroy()
    except Exception:
        pass


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    quiet = "--quiet" in argv
    as_json = "--json" in argv
    autostart = "--autostart" in argv
    origins = [argv[i + 1] for i, a in enumerate(argv[:-1]) if a == "--allow-origin"]
    words = [a for i, a in enumerate(argv) if not a.startswith("--") and (i == 0 or argv[i - 1] != "--allow-origin")]
    first = words[0] if words else "status"
    from_link = first.lower().startswith(PROTOCOL + ":")
    action = parse_link(first) if from_link else first.lower()
    if from_link and action is None:
        return 2  # a link we do not handle: ignore it, do nothing
    if action not in CLI_ACTIONS:
        result = {"ok": False, "message": f"Unknown action {first[:40]!r}. Use one of: {', '.join(CLI_ACTIONS)}."}
    elif action == "start":
        result = start()
    elif action == "stop":
        result = stop()
    elif action == "restart":
        result = restart()
    elif action == "install":
        extra = {"shortcut": None} if "--no-shortcuts" in argv else {}
        result = install(autostart=autostart, allow_origins=origins, **extra)
    elif action == "uninstall":
        result = uninstall()
    else:
        st = bridge_status(port=launcher_settings()["port"])
        result = dict(st, ok=True, message=(
            f"The audio bridge {st.get('bridgeVersion', '')} is running. Recording: {st.get('recording')}. "
            f"Interface open: {'yes' if st.get('captureOpen') else 'no'}."
            if st["running"] else "The audio bridge is not running."
        ))
    if sys.stdout is not None and (as_json or not quiet):
        print(json.dumps(result, indent=2) if as_json else result.get("message", ""))
    elif not quiet and not (from_link and result.get("ok")):
        # no console: say how it went, except for a link that worked (the studio shows the bridge itself)
        _show(result)
    if result.get("ok"):
        return 0
    return 3 if result.get("refused") else 1
