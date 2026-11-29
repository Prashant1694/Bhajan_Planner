"""Bridge protocol versioning, capture-rate telemetry, and a static check that every global name the bridge
references exists (catches NameErrors in hardware code paths that tests can't run).

Run: python -m unittest discover -s tests/python   (also run by tests/bridgePython.test.js via npm test)
"""
import builtins
import importlib.util
import os
import random
import sys
import symtable
import unittest

SCRIPTS = os.path.join(os.path.dirname(__file__), "..", "..", "scripts")
BRIDGE_PATH = os.path.join(SCRIPTS, "local_asio_bridge.py")
_spec = importlib.util.spec_from_file_location("local_asio_bridge", BRIDGE_PATH)
bridge = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bridge)

from bp_bridge import protocol, routing, telemetry  # noqa: E402  (bridge import put scripts/ on sys.path)


class VersionTests(unittest.TestCase):
    def test_hello_version_fields(self):
        f = protocol.version_fields()
        self.assertEqual(f["protocol"], "BPAS-v1", "legacy marker kept for old studio pages")
        self.assertGreaterEqual(f["protocolVersion"], 2)
        self.assertEqual(f["bridgeVersion"], protocol.BRIDGE_VERSION)
        for cap in ("bpas", "bpmc", "input-levels", "routing", "capture-stats"):
            self.assertIn(cap, f["capabilities"])

    def test_main_script_reexports_package_code(self):
        self.assertIs(bridge.route_channels_frame, routing.route_channels_frame)
        self.assertIs(bridge.pack_bpas_packet, protocol.pack_bpas_packet)
        self.assertEqual(bridge.PROTOCOL_VERSION, protocol.PROTOCOL_VERSION)


class CaptureRateMeterTests(unittest.TestCase):
    def test_measures_interface_clock_drift_despite_block_jitter(self):
        rng = random.Random(7)
        meter = telemetry.CaptureRateMeter()
        true_rate = 48000 * (1 + 50e-6)  # interface crystal 50 ppm fast
        frames = 0
        t = 0.0
        while t < 120:
            t += 0.1  # telemetry tick
            # frames delivered so far arrive in 512-frame blocks with arrival jitter
            delivered = int((t - rng.uniform(0, 0.02)) * true_rate) // 512 * 512
            frames = max(frames, delivered)
            meter.update(frames, t)
        self.assertAlmostEqual(meter.drift_ppm(48000), 50, delta=5)

    def test_needs_enough_history_and_resets_on_counter_restart(self):
        meter = telemetry.CaptureRateMeter(min_span_s=5)
        meter.update(0, 0.0)
        meter.update(48000, 1.0)
        meter.update(96000, 2.0)
        self.assertIsNone(meter.rate_hz(), "too little history")
        meter.update(10, 3.0)  # device switched: counter restarted
        self.assertEqual(len(meter.samples), 1)


class NoUndefinedGlobalsTests(unittest.TestCase):
    def check(self, module, path):
        with open(path, encoding="utf-8") as fh:
            table = symtable.symtable(fh.read(), path, "exec")
        missing = set()

        def walk(t):
            for child in t.get_children():
                for sym in child.get_symbols():
                    if sym.is_referenced() and sym.is_global():
                        name = sym.get_name()
                        if name not in vars(module) and not hasattr(builtins, name):
                            missing.add(f"{child.get_name()}: {name}")
                walk(child)

        walk(table)
        return sorted(missing)

    @unittest.skipUnless(sys.platform == "win32", "the bridge's capture code is Windows-only")
    def test_bridge_and_package_reference_only_defined_names(self):
        self.assertEqual(self.check(bridge, BRIDGE_PATH), [])
        for mod in (protocol, routing, telemetry):
            self.assertEqual(self.check(mod, mod.__file__), [], mod.__name__)


if __name__ == "__main__":
    unittest.main()
