"""The bridge launcher: links, one-time setup (against a fake registry: the real one is never touched) and a
real bridge started and stopped through it, with the synthetic test source, in temporary folders.

Also the bridge behaviour the launcher relies on: the audio interface opens only while a studio is
connected or a recording runs, and only a local program may stop the bridge, never while it records."""
import base64
import json
import os
import socket
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = os.path.join(os.path.dirname(__file__), "..", "..", "scripts")
sys.path.insert(0, SCRIPTS)

from bp_bridge import launcher  # noqa: E402


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class StudioSocket:
    """A browser-like WebSocket client (sends an Origin header), blocking, enough for these tests."""

    def __init__(self, port, path, origin="http://localhost:5077"):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=5)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall(
            (
                f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nOrigin: {origin}\r\n\r\n"
            ).encode()
        )
        head = b""
        while b"\r\n\r\n" not in head:
            head += self.sock.recv(4096)
        self.status, rest = head.split(b"\r\n\r\n", 1)
        self.ws = launcher._Ws(self.sock, rest)

    def recv_json(self):
        return json.loads(self.ws.recv_text())

    def request(self, rid, op, **fields):
        self.ws.send_text(json.dumps({"type": "req", "id": rid, "op": op, **fields}))
        while True:
            msg = self.recv_json()
            if msg.get("type") == "res" and msg.get("id") == rid:
                return msg

    def close(self):
        self.ws.close()


class FakeRegistry:
    def __init__(self):
        self.values = {}

    def set(self, path, name, value):
        self.values[(path, name)] = value

    def delete_value(self, path, name):
        self.values.pop((path, name), None)

    def delete_tree(self, path):
        for key in [k for k in self.values if k[0] == path or k[0].startswith(path + "\\")]:
            del self.values[key]


class LinkTests(unittest.TestCase):
    def test_only_start_links_are_accepted(self):
        for url in ("bhajan-bridge://start", "bhajan-bridge://start/", "BHAJAN-BRIDGE://Start", "bhajan-bridge:start"):
            self.assertEqual(launcher.parse_link(url), "start", url)
        for url in (
            "bhajan-bridge://stop",
            "bhajan-bridge://restart",
            "bhajan-bridge://install",
            "bhajan-bridge://uninstall",
            "bhajan-bridge://start?args=--allow-origin%20https://evil.example",
            "bhajan-bridge://start#x",
            'bhajan-bridge://start" --evil',
            "bhajan-bridge://start/../stop",
            "https://start",
            "",
            None,
        ):
            self.assertIsNone(launcher.parse_link(url), url)

    def test_main_ignores_other_links(self):
        self.assertEqual(launcher.main(["bhajan-bridge://stop", "--quiet"]), 2)
        self.assertEqual(launcher.main(["bhajan-bridge://start?x=1", "--quiet"]), 2)

    def test_bridge_command(self):
        cmd = launcher.bridge_command(17940, ["--allow-origin", "https://studio.example"])
        self.assertTrue(cmd[0].lower().endswith(("pythonw.exe", "python.exe", "python", "python3")))
        self.assertEqual(cmd[1:3], ["-u", str(launcher.BRIDGE_SCRIPT)])
        self.assertEqual(cmd[3:], ["--allow-origin", "https://studio.example"])
        self.assertEqual(launcher.bridge_command(18000, [])[-2:], ["--port", "18000"])


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = {k: os.environ.get(k) for k in ("APPDATA", "LOCALAPPDATA")}
        os.environ["APPDATA"] = os.path.join(self.tmp.name, "roaming")
        os.environ["LOCALAPPDATA"] = os.path.join(self.tmp.name, "local")

    def tearDown(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def test_install_and_uninstall(self):
        reg = FakeRegistry()
        made = []
        res = launcher.install(
            autostart=True,
            allow_origins=["https://studio.example"],
            registry=reg,
            shortcut=lambda lnk, target, args, desc, wd: made.append((str(lnk), target, args)),
        )
        self.assertTrue(res["ok"])
        cls = launcher.CLASS_KEY
        self.assertEqual(reg.values[(cls, "URL Protocol")], "")
        self.assertEqual(reg.values[(cls + r"\shell\open", "FriendlyAppName")], "Bhajan Planner Audio Bridge")
        command = reg.values[(cls + r"\shell\open\command", "")]
        self.assertTrue(command.endswith(f'"{launcher.LAUNCHER_SCRIPT}" "%1"'), command)
        self.assertTrue(command.startswith('"') and "python" in command.lower(), command)
        self.assertTrue(
            reg.values[(launcher.RUN_KEY, launcher.RUN_VALUE)].endswith(f'"{launcher.LAUNCHER_SCRIPT}" start --quiet'),
            "the start at sign-in shows no dialog",
        )
        actions = sorted(a.rsplit(" ", 1)[-1] for _l, _t, a in made if str(launcher.LAUNCHER_SCRIPT) in a)
        self.assertEqual(actions, ["restart", "start", "status", "stop"])
        self.assertEqual(len(made), 5, "four actions and the logs folder")
        settings = launcher.launcher_settings()
        self.assertEqual(settings["args"], ["--allow-origin", "https://studio.example"])
        self.assertTrue(settings["autostart"])
        # running setup again does not repeat the site
        launcher.install(autostart=False, allow_origins=["https://studio.example"], registry=reg, shortcut=None)
        self.assertEqual(launcher.launcher_settings()["args"], ["--allow-origin", "https://studio.example"])
        self.assertNotIn((launcher.RUN_KEY, launcher.RUN_VALUE), reg.values, "no start at sign-in when not chosen")

        launcher.uninstall(registry=reg)
        self.assertFalse([k for k in reg.values if k[0].startswith(cls)])

    def test_the_windows_installer_makes_the_start_menu_entries_itself(self):
        calls = []
        with mock.patch.object(launcher, "install", lambda **kw: calls.append(kw) or {"ok": True}):
            launcher.main(["install", "--quiet", "--no-shortcuts", "--allow-origin", "https://studio.example"])
            launcher.main(["install", "--quiet", "--autostart"])
        self.assertEqual(calls[0], {"autostart": False, "allow_origins": ["https://studio.example"], "shortcut": None})
        self.assertEqual(calls[1], {"autostart": True, "allow_origins": []}, "the .cmd setup still makes them")


class LiveBridgeTests(unittest.TestCase):
    """A real bridge process, started and stopped by the launcher (test source, temporary folders)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = {k: os.environ.get(k) for k in ("APPDATA", "LOCALAPPDATA")}
        os.environ["APPDATA"] = os.path.join(self.tmp.name, "roaming")
        os.environ["LOCALAPPDATA"] = os.path.join(self.tmp.name, "local")
        self.port = free_port()
        self.args = [
            "--test-source", "--device", "test:source", "--no-origin-prompt",
            "--recordings-dir", os.path.join(self.tmp.name, "rec"), "--release-after", "0.5",
        ]

    def tearDown(self):
        try:
            if launcher.bridge_status(port=self.port)["running"]:
                launcher.stop(port=self.port)
        finally:
            for k, v in self.saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
            time.sleep(0.3)
            self.tmp.cleanup()

    def wait_for(self, pred, seconds=8.0):
        deadline = time.time() + seconds
        while time.time() < deadline:
            if pred():
                return True
            time.sleep(0.1)
        return pred()

    def test_start_on_demand_interface_and_stop(self):
        res = launcher.start(port=self.port, args=self.args)
        self.assertTrue(res["ok"], res)
        self.assertFalse(res["already"])
        self.assertIn("shutdown", res["capabilities"])
        self.assertFalse(res["captureOpen"], "no studio connected: the interface stays closed")
        log = Path(res["log"])
        self.assertTrue(log.is_file() and log.parent == launcher.logs_dir())

        again = launcher.start(port=self.port, args=self.args)
        self.assertTrue(again["ok"] and again["already"], "a second start finds the running bridge")

        studio = StudioSocket(self.port, "/")
        self.assertIn(b"101", studio.status)
        self.assertTrue(self.wait_for(lambda: launcher.bridge_status(port=self.port)["captureOpen"]), "a studio opens the interface")
        studio.close()
        self.assertTrue(self.wait_for(lambda: not launcher.bridge_status(port=self.port)["captureOpen"]), "released after the studio left")

        page = StudioSocket(self.port, "/?mode=storage")
        page.recv_json()
        refused = page.request(1, "shutdown")
        self.assertFalse(refused["ok"])
        self.assertEqual(refused["code"], "forbidden", "a web page cannot stop the bridge")
        rec = page.request(2, "record-start", sessionDate="2026-11-28", sessionUid="launcher_1")
        self.assertTrue(rec["ok"], rec)
        self.assertTrue(self.wait_for(lambda: launcher.bridge_status(port=self.port)["captureOpen"]), "a recording opens the interface")
        page.close()
        time.sleep(1.0)
        st = launcher.bridge_status(port=self.port)
        self.assertEqual(st["recording"], "recording", "the recording goes on with no studio connected")
        self.assertTrue(st["captureOpen"], "and keeps the interface open")

        busy = launcher.stop(port=self.port)
        self.assertFalse(busy["ok"])
        self.assertTrue(busy["refused"])
        self.assertEqual(busy["code"], "busy")

        page = StudioSocket(self.port, "/?mode=storage")
        page.recv_json()
        done = page.request(3, "record-stop")
        self.assertTrue(done["ok"], done)
        self.assertGreater(done["recording"]["frames"], 0)
        page.close()

        stopped = launcher.stop(port=self.port)
        self.assertTrue(stopped["ok"], stopped)
        self.assertFalse(launcher.port_in_use(port=self.port))
        text = log.read_text(encoding="utf-8", errors="replace")
        self.assertIn("Stopping (asked by the launcher)", text)
        self.assertIn("Released the audio interface", text)

    def test_starts_with_folder_names_in_any_script(self):
        # e.g. a Windows user name in Gujarati: the recordings folder is printed to the log at start-up
        folder = os.path.join(self.tmp.name, "\u0aad\u0a9c\u0aa8 \u092d\u091c\u0928")
        args = list(self.args)
        args[args.index("--recordings-dir") + 1] = folder
        res = launcher.start(port=self.port, args=args)
        self.assertTrue(res["ok"], res)
        self.assertTrue(launcher.stop(port=self.port)["ok"])
        printed = [ln for ln in Path(res["log"]).read_text(encoding="utf-8").splitlines() if "Recordings folder:" in ln]
        self.assertTrue(printed and "\u0aad\u0a9c\u0aa8 \u092d\u091c\u0928" in printed[0], printed)

    def test_stop_ends_the_process_while_a_studio_is_connected(self):
        res = launcher.start(port=self.port, args=self.args)
        self.assertTrue(res["ok"], res)
        log = Path(res["log"])
        monitor = StudioSocket(self.port, "/")
        page = StudioSocket(self.port, "/?mode=storage")
        try:
            page.recv_json()
            stopped = launcher.stop(port=self.port)
            self.assertTrue(stopped["ok"], stopped)

            def exited():  # Windows refuses to delete the log while the bridge process holds it open
                try:
                    log.unlink()
                    return True
                except PermissionError:
                    return False

            self.assertTrue(self.wait_for(exited), "the process ends although studio tabs are still open")
        finally:
            monitor.close()
            page.close()


if __name__ == "__main__":
    unittest.main()
