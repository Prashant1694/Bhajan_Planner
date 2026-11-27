// Runs the local audio bridge's Python unit tests as part of `npm test`.
// Skips (rather than fails) on machines without Python, e.g. the Railway build.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function findPython() {
  for (const cmd of ["python", "python3", "py"]) {
    const r = spawnSync(cmd, ["--version"], { encoding: "utf8" });
    if (r.status === 0) return cmd;
  }
  return null;
}

test("local audio bridge: CH1/CH2 routing and BPAS/BPMC packet format (Python unittest)", (t) => {
  const py = findPython();
  if (!py) {
    t.skip("Python not installed");
    return;
  }
  const r = spawnSync(py, ["-m", "unittest", "discover", "-s", path.join(__dirname, "python"), "-v"], {
    encoding: "utf8",
    timeout: 60000
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});
