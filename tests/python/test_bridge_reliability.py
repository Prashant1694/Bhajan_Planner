"""Audit P3.5 on the bridge: one slow studio connection no longer holds up the others' audio (each client
has an outbox and a writer of its own, and is dropped 2 s behind), and a long storage request (a dialog, a
plugin's editor) no longer holds up the requests after it on the same connection."""
import asyncio
import json
import os
import socket
import sys
import time
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import test_bridge_server as base  # noqa: E402

WsClient = base.WsClient
bridge = base.bridge


@unittest.skipIf(bridge is None, "the bridge module does not import here")
class ClientOutboxTests(unittest.TestCase):
    def run_async(self, coro):
        loop = asyncio.new_event_loop()
        try:
            return loop.run_until_complete(coro)
        finally:
            loop.close()

    def test_messages_go_out_in_order(self):
        async def scenario():
            sent = []

            async def send(payload, is_text):
                await asyncio.sleep(0)
                sent.append((payload, is_text))

            box = bridge.ClientOutbox(send, lambda reason: None)
            for i in range(50):
                self.assertTrue(box.put(bytes([i]), i % 5 == 0))
            for _ in range(200):
                await asyncio.sleep(0)
            box.close()
            return sent

        sent = self.run_async(scenario())
        self.assertEqual([p[0] for p, _ in sent], list(range(50)))
        self.assertEqual([t for _, t in sent][:6], [True, False, False, False, False, True])

    def test_a_client_two_seconds_behind_is_dropped_once(self):
        async def scenario():
            now = [100.0]
            drops = []
            stuck = asyncio.Event()

            async def send(payload, is_text):
                await stuck.wait()  # a client that never takes anything

            box = bridge.ClientOutbox(send, drops.append, clock=lambda: now[0])
            self.assertTrue(box.put(b"a" * 100))
            await asyncio.sleep(0)
            self.assertTrue(box.put(b"b" * 100))
            now[0] += 1.5
            self.assertTrue(box.put(b"c" * 100), "1.5 s behind: still kept")
            now[0] += 0.6
            self.assertFalse(box.put(b"d" * 100), "2.1 s behind: dropped")
            self.assertFalse(box.put(b"e" * 100))
            box.close()
            return drops, box.dropped

        drops, reason = self.run_async(scenario())
        self.assertEqual(len(drops), 1)
        self.assertIn("2 s behind", reason)

    def test_a_failing_send_drops_the_client(self):
        async def scenario():
            drops = []

            async def send(payload, is_text):
                raise ConnectionResetError("gone")

            box = bridge.ClientOutbox(send, drops.append)
            box.put(b"x")
            for _ in range(20):
                await asyncio.sleep(0)
            return drops

        self.assertEqual(self.run_async(scenario()), ["send failed"])


@unittest.skipIf(bridge is None or sys.platform != "win32", "the bridge server runs on Windows only")
class BridgeReliabilityTests(base.BridgeServerTests):
    def test_storage_channel_and_bit_exact_stems(self):  # (run by test_bridge_server.py)
        pass

    async def _slow_reader(self, origin):
        # A connection with a tiny receive buffer that reads nothing: its data backs up at once.
        sock = socket.socket()
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 2048)
        sock.setblocking(False)
        await asyncio.get_running_loop().sock_connect(sock, ("127.0.0.1", self.port))
        reader, writer = await asyncio.open_connection(sock=sock)
        writer.transport.pause_reading()
        key = "dGhlIHNhbXBsZSBub25jZQ=="
        writer.write(
            (
                f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nOrigin: {origin}\r\n\r\n"
            ).encode()
        )
        await writer.drain()
        return reader, writer

    def test_a_slow_client_does_not_hold_up_the_others_and_is_dropped(self):
        origin = "http://localhost:5000"

        async def scenario():
            fast, status = await WsClient.connect(self.port, "/", origin)
            self.assertIn("101", status)
            slow_reader, slow_writer = await self._slow_reader(origin)
            await asyncio.sleep(0.5)
            got = 0
            started = time.monotonic()
            while time.monotonic() - started < 6.0:
                opcode, data = await asyncio.wait_for(fast.recv(), 5)
                if opcode == 0x2:
                    got += len(data)
            # Let the dropped connection's buffered bytes through: it ends (the bridge closed it).
            slow_writer.transport.resume_reading()
            closed = False
            try:
                while True:
                    chunk = await asyncio.wait_for(slow_reader.read(65536), 5)
                    if not chunk:
                        closed = True
                        break
            except asyncio.TimeoutError:
                closed = False
            fast.close()
            slow_writer.close()
            return got, closed

        got, closed = asyncio.run(scenario())
        # 48 kHz stereo 16-bit: about 192 KB per second of audio; 6 s while the other client reads nothing.
        self.assertGreater(got, 4 * 192000, f"the fast client kept getting audio ({got} bytes in 6 s)")
        self.assertTrue(closed, "the connection that read nothing was dropped")

    def test_a_long_storage_request_does_not_hold_up_the_next_ones(self):
        origin = "http://localhost:5000"
        saved = bridge.tk_choose_folder

        def slow_dialog(start_dir):
            time.sleep(2.0)  # a folder dialog the operator has not answered yet
            return ""

        bridge.tk_choose_folder = slow_dialog
        try:

            async def scenario():
                ws, status = await WsClient.connect(self.port, "/?mode=storage", origin)
                self.assertIn("101", status)
                await ws.recv()  # storage-info
                await ws.send(0x1, json.dumps({"type": "req", "id": 1, "op": "choose-folder"}).encode())
                t0 = time.monotonic()
                await ws.send(0x1, json.dumps({"type": "req", "id": 2, "op": "info"}).encode())
                order = []
                while len(order) < 2:
                    opcode, data = await asyncio.wait_for(ws.recv(), 10)
                    if opcode != 0x1:
                        continue
                    msg = json.loads(data)
                    if msg.get("type") == "res":
                        order.append((msg["id"], time.monotonic() - t0, msg.get("ok")))
                ws.close()
                return order

            order = asyncio.run(scenario())
        finally:
            bridge.tk_choose_folder = saved
        self.assertEqual([o[0] for o in order], [2, 1], "the quick request answers first")
        self.assertLess(order[0][1], 1.0, "and at once")
        self.assertTrue(order[1][2], "the dialog's request still answers")


if __name__ == "__main__":
    unittest.main()
