// Runs the local audio bridge's Python unit tests as part of `npm test`.
// Skips (rather than fails) on machines without Python, e.g. the Railway build.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { findPython } = require("./helpers/python");

test("local audio bridge: CH1/CH2 routing and BPAS/BPMC packet format (Python unittest)", (t) => {
  const py = findPython();
  if (!py) {
    t.skip("Python not installed");
    return;
  }
  const r = spawnSync(py, ["-B", "-m", "unittest", "discover", "-s", path.join(__dirname, "python"), "-v"], {
    encoding: "utf8",
    stdio: "pipe",
    timeout: 60000
  });
  if (r.status !== 0) {
    // unittest prints one "=====" block per failure after the run; report those, not the full log.
    const out = `${r.stdout || ""}\n${r.stderr || ""}`;
    const firstFailure = out.indexOf("\n======");
    assert.fail(`Python unit tests failed (exit ${r.status}, ${r.signal || "no signal"}):\n${firstFailure >= 0 ? out.slice(firstFailure) : out.slice(-4000)}`);
  }
});
