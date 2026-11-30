"""The real bridge server end to end, with the synthetic test source instead of hardware: origin check,
storage channel (write / read / list over the WebSocket), and bit-exact stem recording."""
import asyncio
import base64
import json
import os
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

SCRIPTS = os.path.join(os.path.dirname(__file__), "..", "..", "scripts")
sys.path.insert(0, SCRIPTS)

try:
    import local_asio_bridge as bridge  # noqa: E402
except Exception as err:  # pragma: no cover - non-Windows hosts without ctypes.wintypes support
    bridge = None
    IMPORT_ERROR = err


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def tri(n):
    ph = n % 48
    return (ph if ph < 24 else 48 - ph) * 1365 - 16380


def noise_sequence(count):
    x = 0x2545F491
    out = []
    for _ in range(count):
        x ^= (x << 13) & 0xFFFFFFFF
        x ^= x >> 17
        x ^= (x << 5) & 0xFFFFFFFF
        out.append(((x >> 16) - 32768) >> 3)
    return out


def stem_values(path):
    data = Path(path).read_bytes()
    declared = struct.unpack("<I", data[40:44])[0]
    pcm = data[44 : 44 + declared]
    vals = []
    for i in range(0, len(pcm), 3):
        v = pcm[i] | (pcm[i + 1] << 8) | (pcm[i + 2] << 16)
        vals.append(v - (1 << 24) if v & 0x800000 else v)
    return vals


class WsClient:
    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer

    @classmethod
    async def connect(cls, port, path, origin):
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n" + (f"Origin: {origin}\r\n" if origin else "") + "\r\n"
        )
        writer.write(req.encode())
        await writer.drain()
        head = await reader.readuntil(b"\r\n\r\n")
        return cls(reader, writer), head.split(b"\r\n")[0].decode()

    async def send(self, opcode, payload):
        mask = os.urandom(4)
        n = len(payload)
        hdr = bytearray([0x80 | opcode])
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126)
            hdr += struct.pack("!H", n)
        else:
            hdr.append(0x80 | 127)
            hdr += struct.pack("!Q", n)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.writer.write(bytes(hdr) + mask + masked)
        await self.writer.drain()

    async def recv(self):
        hdr = await self.reader.readexactly(2)
        opcode, n = hdr[0] & 0x0F, hdr[1] & 0x7F
        if n == 126:
            n = struct.unpack("!H", await self.reader.readexactly(2))[0]
        elif n == 127:
            n = struct.unpack("!Q", await self.reader.readexactly(8))[0]
        data = await self.reader.readexactly(n) if n else b""
        return opcode, data

    async def request(self, rid, op, **fields):
        await self.send(0x1, json.dumps({"type": "req", "id": rid, "op": op, **fields}).encode())
        while True:
            opcode, data = await self.recv()
            if opcode == 0x2 and data[:4] == b"BPFR" and struct.unpack("<I", data[4:8])[0] == rid:
                return data[8:]
            if opcode == 0x1:
                msg = json.loads(data)
                if msg.get("type") == "res" and msg.get("id") == rid:
                    return msg

    def close(self):
        self.writer.close()


# The bridge is Windows software (WASAPI/ASIO capture); on other hosts the module may import but the
# server cannot run, so these tests run on Windows only.
@unittest.skipIf(bridge is None or sys.platform != "win32", "the bridge server runs on Windows only")
class BridgeServerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved_env = os.environ.get("APPDATA")
        os.environ["APPDATA"] = self.tmp.name  # never touch the real bridge config
        self.saved = (bridge._list_hardware_audio_devices, bridge.enumerate_windows_asio_registry, bridge._get_active_capture_endpoint_ids, bridge._TEST_SOURCE)
        bridge._list_hardware_audio_devices = lambda include_loopback=False, in_use=None: []
        bridge.enumerate_windows_asio_registry = lambda: []
        bridge._get_active_capture_endpoint_ids = lambda: set()
        bridge._TEST_SOURCE = bridge.make_test_source_device(48000, 0.0)
        self.port = free_port()
        self.rec_dir = os.path.join(self.tmp.name, "recordings")
        self.loop = asyncio.new_event_loop()
        self.task = None

        def run():
            asyncio.set_event_loop(self.loop)
            self.task = self.loop.create_task(
                bridge.run_bridge("127.0.0.1", self.port, "test:source", 48000, 512, recordings_dir=self.rec_dir, origin_prompt=False)
            )
            try:
                self.loop.run_until_complete(self.task)
            except BaseException:
                pass

        self.thread = threading.Thread(target=run, daemon=True)
        self.thread.start()
        deadline = time.time() + 10
        while time.time() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.05)

    def tearDown(self):
        if self.task is not None:
            self.loop.call_soon_threadsafe(self.task.cancel)
        self.thread.join(5)
        if not self.thread.is_alive():
            self.loop.close()
        (bridge._list_hardware_audio_devices, bridge.enumerate_windows_asio_registry, bridge._get_active_capture_endpoint_ids, bridge._TEST_SOURCE) = self.saved
        if self.saved_env is None:
            os.environ.pop("APPDATA", None)
        else:
            os.environ["APPDATA"] = self.saved_env
        self.tmp.cleanup()

    def test_storage_channel_and_bit_exact_stems(self):
        async def scenario():
            _c, status = await WsClient.connect(self.port, "/?mode=storage", "https://evil.example")
            self.assertIn("403", status, "an unknown web site is refused")
            _c.close()

            c, status = await WsClient.connect(self.port, "/?mode=storage", "http://localhost:5000")
            self.assertIn("101", status)
            _op, hello = await c.recv()
            info = json.loads(hello)
            self.assertEqual(info["type"], "storage-info")
            self.assertTrue(info["storage"]["path"].endswith("BhajanPlanner"))
            self.assertIn("record-stems", info["capabilities"])

            res = await c.request(1, "record-start", sessionDate="2026-11-28", sessionUid="itest_1")
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["recording"]["state"], "recording")
            self.assertTrue(res["recording"]["bitExact"])

            # the browser's side of the session goes into the same folder through the storage channel
            sess = ["Recordings", "2026-11-28", "itest_1"]
            meta = json.dumps({"path": sess + ["project.json"], "offset": 0}).encode()
            body = b'{"hello": "studio"}'
            await c.send(0x2, b"BPFW" + struct.pack("<II", 2, len(meta)) + meta + body)
            while True:
                op, data = await c.recv()
                if op == 0x1 and json.loads(data).get("id") == 2:
                    self.assertTrue(json.loads(data)["ok"])
                    break
            self.assertEqual(await c.request(3, "read", path=sess + ["project.json"], offset=0, length=100), body)
            bad = await c.request(4, "read", path=["..", "secret.txt"], offset=0, length=10)
            self.assertFalse(bad["ok"])
            busy = await c.request(8, "trash", path=sess)
            self.assertFalse(busy["ok"], "the session being recorded cannot be deleted")
            self.assertEqual(busy["code"], "busy")

            await asyncio.sleep(1.5)
            res = await c.request(5, "record-stop")
            self.assertTrue(res["ok"], res)
            rec = res["recording"]
            self.assertEqual(rec["state"], "stopped")
            self.assertGreater(rec["frames"], 40000)
            self.assertEqual(rec["droppedFrames"], 0)
            listing = await c.request(6, "list", path=sess)
            names = {e["name"] for e in listing["entries"]}
            self.assertTrue({"Ch1_Vocals_DRY.wav", "Ch2_Instruments_DRY.wav", "bridge-recording.json", "project.json"} <= names)
            # A second take into the same session folder is refused: the first take stays as it is.
            again = await c.request(7, "record-start", sessionDate="2026-11-28", sessionUid="itest_1")
            self.assertFalse(again["ok"])
            self.assertEqual(again["code"], "exists")
            c.close()
            return rec

        rec = asyncio.run(scenario())
        sdir = Path(self.rec_dir) / "BhajanPlanner" / "Recordings" / "2026-11-28" / "itest_1"
        ch1 = stem_values(sdir / "Ch1_Vocals_DRY.wav")
        ch2 = stem_values(sdir / "Ch2_Instruments_DRY.wav")
        self.assertEqual(len(ch1), rec["frames"])
        self.assertEqual(len(ch1), len(ch2))
        self.assertTrue(all(v % 256 == 0 for v in ch1 + ch2), "16-bit source samples land on the 16-bit grid")
        seq = noise_sequence(48000 * 20)
        first = [v // 256 for v in ch2[:6]]
        n0 = next(i for i in range(len(seq) - 6) if seq[i : i + 6] == first)
        self.assertEqual([v // 256 for v in ch2], seq[n0 : n0 + len(ch2)], "CH2 is the source sample for sample")
        self.assertEqual([v // 256 for v in ch1], [tri(n0 + i) for i in range(len(ch1))], "CH1 is exact and aligned with CH2")


if __name__ == "__main__":
    unittest.main()
