// Runs the local audio bridge's Python unit tests as part of `npm test`, one test per Python module (a failure
// names its module, and each has its own time limit: audit P8.2). Skips (rather than fails) on machines without
// Python, e.g. the Railway build.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { findPython } = require("./helpers/python");

const PY_DIR = path.join(__dirname, "python");
const modules = fs.readdirSync(PY_DIR).filter((f) => /^test_.*\.py$/.test(f)).map((f) => f.slice(0, -3)).sort();

test("local audio bridge: the Python unit tests are found", () => {
  assert.ok(modules.length >= 10, `${modules.length} Python test modules`);
});

for (const mod of modules) {
  test(`local audio bridge (Python): ${mod}`, (t) => {
    const py = findPython();
    if (!py) {
      t.skip("Python not installed");
      return;
    }
    const r = spawnSync(py, ["-B", "-m", "unittest", mod, "-v"], {
      cwd: PY_DIR,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 120000
    });
    if (r.status !== 0) {
      // unittest prints one "=====" block per failure after the run; report those, not the full log.
      const out = `${r.stdout || ""}\n${r.stderr || ""}`;
      const firstFailure = out.indexOf("\n======");
      assert.fail(`${mod} failed (exit ${r.status}, ${r.signal || "no signal"}):\n${firstFailure >= 0 ? out.slice(firstFailure) : out.slice(-4000)}`);
    }
  });
}
