// Python for the tests that drive the local audio bridge (scripts/local_asio_bridge.py).
// - findPython(): a Python 3 interpreter on PATH, or null (the tests then skip).
// - bridgePython(): the same, but only on Windows: the bridge itself is Windows software
//   (WASAPI/ASIO through ctypes.wintypes), so it cannot be imported elsewhere (e.g. Linux CI).
// - HARDWARE_TESTS: tests that open the real capture devices run only on request
//   (BP_HARDWARE_TESTS=1 on Windows), never as part of a plain `npm test`.
// Always pass "-B" so a test run leaves no __pycache__ folders in the repository.
const { spawnSync } = require("node:child_process");

let cached;

function findPython() {
  if (cached !== undefined) return cached;
  cached = null;
  for (const cmd of ["python", "python3", "py"]) {
    const r = spawnSync(cmd, ["-B", "-c", "import sys; print(sys.version_info[0])"], {
      encoding: "utf8",
      stdio: "pipe",
      timeout: 15000
    });
    if (r.status === 0 && String(r.stdout).trim() === "3") {
      cached = cmd;
      break;
    }
  }
  return cached;
}

function bridgePython() {
  return process.platform === "win32" ? findPython() : null;
}

const HARDWARE_TESTS = process.platform === "win32" && process.env.BP_HARDWARE_TESTS === "1";

module.exports = { findPython, bridgePython, HARDWARE_TESTS };
