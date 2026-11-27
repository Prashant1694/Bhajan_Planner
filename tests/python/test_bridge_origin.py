"""Which pages may connect to the bridge: localhost yes, other sites only after one approval."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))

from bp_bridge.origin import OriginPolicy, is_local_origin, normalize_origin  # noqa: E402


class OriginTests(unittest.TestCase):
    def test_normalize(self):
        self.assertEqual(normalize_origin("HTTPS://Studio.Example:443/"), "https://studio.example")
        self.assertEqual(normalize_origin("http://localhost:5000"), "http://localhost:5000")
        self.assertEqual(normalize_origin("http://[::1]:5000"), "http://[::1]:5000")

    def test_local_pages_and_local_programs_are_allowed(self):
        policy = OriginPolicy()
        for o in ("http://localhost:5000", "http://127.0.0.1:5077", "http://[::1]:8080", "http://studio.localhost"):
            self.assertTrue(is_local_origin(o), o)
            self.assertTrue(policy.check(o), o)
        self.assertTrue(policy.check(None), "no Origin header = a local program, not a web page")
        self.assertFalse(policy.check("null"), "opaque origins (sandboxed frames, files) are refused")

    def test_other_sites_need_one_approval_which_is_remembered(self):
        asked = []
        saved = []
        cfg = {}
        policy = OriginPolicy(config=cfg, save=lambda c: saved.append(dict(c)), prompt=lambda o: asked.append(o) or True)
        self.assertTrue(policy.check("https://bhajan.example"))
        self.assertTrue(policy.check("https://bhajan.example/"))
        self.assertEqual(asked, ["https://bhajan.example"], "asked once")
        self.assertEqual(cfg["allowedOrigins"], ["https://bhajan.example"])
        self.assertEqual(len(saved), 1)
        fresh = OriginPolicy(config={"allowedOrigins": ["https://bhajan.example"]})
        self.assertTrue(fresh.check("https://bhajan.example"), "remembered across restarts")

    def test_refused_without_prompt_and_after_a_no(self):
        self.assertFalse(OriginPolicy().check("https://evil.example"))
        asked = []
        policy = OriginPolicy(prompt=lambda o: asked.append(o) and False)
        self.assertFalse(policy.check("https://evil.example"))
        self.assertFalse(policy.check("https://evil.example"))
        self.assertEqual(len(asked), 1, "a refusal is not asked again in this run")
        self.assertTrue(OriginPolicy(allowed=["https://bhajan.example"]).check("https://bhajan.example"))


if __name__ == "__main__":
    unittest.main()
