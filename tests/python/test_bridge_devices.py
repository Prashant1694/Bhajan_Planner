"""Hot-plug while stems are recorded (P1.6): the interface is matched by its stable endpoint id, and a
device list change never switches, restarts or re-routes the interface during a recording.

Run: python -m unittest discover -s tests/python   (also run by tests/bridgePython.test.js via npm test)
"""
import importlib.util
import os
import queue
import unittest

BRIDGE_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "local_asio_bridge.py")
_spec = importlib.util.spec_from_file_location("local_asio_bridge", BRIDGE_PATH)
bridge = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bridge)


def dev(idx, name, endpoint, category="external_interface", backend="wasapi_exclusive"):
    return {
        "id": f"wasapi_excl:{idx}",
        "name": name,
        "endpointId": endpoint,
        "backend": backend,
        "deviceCategory": category,
        "maxInputChannels": 2,
        "defaultSampleRate": 48000,
        "hostApi": "Windows WASAPI",
    }


INTERFACE = dev(0, "Focusrite USB", "{E1}")
EARPHONES = dev(0, "Bluetooth Earphones", "{BT}", "onboard")


class SamePhysicalDeviceTests(unittest.TestCase):
    def test_the_interface_is_found_by_its_endpoint_id_after_the_list_moves(self):
        moved = [dict(EARPHONES), dev(1, "Focusrite USB", "{E1}")]
        self.assertIs(bridge.same_physical_device(moved, INTERFACE), moved[1])

    def test_another_unit_with_the_same_name_is_not_the_same_device(self):
        self.assertIsNone(bridge.same_physical_device([dev(0, "Focusrite USB", "{E2}")], INTERFACE))

    def test_backends_without_endpoint_ids_match_by_id_and_name(self):
        asio = {"id": "asio:0", "name": "Yamaha Steinberg USB ASIO", "backend": "asio_com"}
        self.assertEqual(bridge.same_physical_device([dict(asio)], asio), asio)
        self.assertIsNone(bridge.same_physical_device([dict(asio, name="Other ASIO")], asio))
        self.assertIsNone(bridge.same_physical_device([dict(asio)], None))


class HotPlugTests(unittest.TestCase):
    def setUp(self):
        self.saved = bridge.list_audio_devices
        self.routing = {"ch1": "0", "ch2": "1"}
        self.ctl = bridge._ActiveCaptureController([dict(INTERFACE)], dict(INTERFACE), 48000, 512, queue.Queue(), {}, self.routing)
        self.switched = []
        self.ctl.switch_device = lambda device_id: self.switched.append(device_id) or True

    def tearDown(self):
        bridge.list_audio_devices = self.saved

    def plug(self, devices):
        bridge.list_audio_devices = lambda include_loopback=False, in_use=None: devices

    def test_plugging_in_earphones_while_recording_changes_nothing(self):
        self.plug([dict(EARPHONES), dev(1, "Focusrite USB", "{E1}")])
        self.assertEqual(self.ctl.refresh_devices(True, False, keep_selected=True), (False, True))
        self.assertEqual(self.switched, [], "never switched during a recording")
        self.assertEqual(self.ctl.selected["endpointId"], "{E1}")
        self.assertEqual(self.ctl.selected["id"], "wasapi_excl:1", "the same interface under its new list entry")
        self.assertEqual(self.routing, {"ch1": "0", "ch2": "1"}, "the routing is untouched")

    def test_the_interface_vanishing_while_recording_does_not_switch_either(self):
        self.plug([dict(EARPHONES)])
        self.assertEqual(self.ctl.refresh_devices(True, False, keep_selected=True), (False, True))
        self.assertEqual(self.switched, [])
        self.assertEqual(self.ctl.selected["endpointId"], "{E1}")

    def test_without_a_recording_a_moved_interface_is_kept(self):
        self.plug([dict(EARPHONES), dev(1, "Focusrite USB", "{E1}")])
        self.assertEqual(self.ctl.refresh_devices(True, False), (False, True))
        self.assertEqual(self.switched, [], "the list moved, the interface did not: no restart")
        self.assertEqual(self.ctl.selected["id"], "wasapi_excl:1")


if __name__ == "__main__":
    unittest.main()
