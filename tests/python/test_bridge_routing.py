"""Unit tests for the local audio bridge's routing and wire format (CH1 = Vocals, CH2 = Instruments).

Run: python -m unittest discover -s tests/python   (also run by tests/bridgePython.test.js via npm test)
"""
import importlib.util
import os
import struct
import unittest

BRIDGE_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "local_asio_bridge.py")
_spec = importlib.util.spec_from_file_location("local_asio_bridge", BRIDGE_PATH)
bridge = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bridge)


class RoutingTests(unittest.TestCase):
    def setUp(self):
        self.frames = 4
        self.in1 = [0.1, 0.2, 0.3, 0.4]   # vocal mic on interface input 1
        self.in2 = [-0.5, -0.6, -0.7, -0.8]  # instrument bus on interface input 2
        self.in3 = [0.9, 0.9, 0.9, 0.9]

    def test_default_routing_keeps_channels_independent(self):
        bus1, bus2 = bridge.route_channels_frame([self.in1, self.in2], self.frames, {})
        self.assertEqual(list(bus1), self.in1)
        self.assertEqual(list(bus2), self.in2)

    def test_swap_routes_input2_to_ch1(self):
        bus1, bus2 = bridge.route_channels_frame([self.in1, self.in2], self.frames, {"ch1": "1", "ch2": "0"})
        self.assertEqual(list(bus1), self.in2)
        self.assertEqual(list(bus2), self.in1)

    def test_arbitrary_pin_selection_on_multichannel_interface(self):
        bus1, bus2 = bridge.route_channels_frame([self.in1, self.in2, self.in3], self.frames, {"ch1": "2", "ch2": "0"})
        self.assertEqual(list(bus1), self.in3)
        self.assertEqual(list(bus2), self.in1)

    def test_single_input_device_leaves_ch2_silent_instead_of_duplicating(self):
        bus1, bus2 = bridge.route_channels_frame([self.in1], self.frames, {})
        self.assertEqual(list(bus1), self.in1)
        self.assertEqual(list(bus2), [0.0] * self.frames)

    def test_out_of_range_or_off_pins_are_silent(self):
        bus1, bus2 = bridge.route_channels_frame([self.in1, self.in2], self.frames, {"ch1": "7", "ch2": "off"})
        self.assertEqual(list(bus1), [0.0] * self.frames)
        self.assertEqual(list(bus2), [0.0] * self.frames)


class PacketTests(unittest.TestCase):
    def test_bpas_packet_layout(self):
        ch1 = [0.25, -0.25, 0.5]
        ch2 = [1.0, 0.0, -1.0]
        pkt = bridge.pack_bpas_packet(ch1, ch2)
        magic, frames = struct.unpack_from("<4sI", pkt, 0)
        self.assertEqual(magic, b"BPAS")
        self.assertEqual(frames, 3)
        body = struct.unpack_from("<6f", pkt, 8)
        self.assertEqual(list(body[:3]), ch1)
        self.assertEqual(list(body[3:]), ch2)
        self.assertEqual(len(pkt), 8 + 6 * 4)

    def test_bpmc_packet_is_planar_per_pin(self):
        pins = [[0.5, 0.5], [-0.25, -0.25], [0.125, 0.125]]
        pkt = bridge.pack_bpmc_packet(pins, 2)
        magic, n_ch, nf = struct.unpack_from("<4sHH", pkt, 0)
        self.assertEqual((magic, n_ch, nf), (b"BPMC", 3, 2))
        body = struct.unpack_from("<6f", pkt, 8)
        self.assertEqual(list(body), [0.5, 0.5, -0.25, -0.25, 0.125, 0.125])


if __name__ == "__main__":
    unittest.main()
