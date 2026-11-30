#!/usr/bin/env node
// `npm test`: runs node --test with the test environment set up once for the whole run.
// - NODE_ENV=test in every test process: the app then never loads the real .env and never opens
//   the project's bhajans.db (see app.js and config/database.js).
// - One temporary folder per run, inside BP_TEST_TMP (default: the system temp folder). Every test
//   process uses it as its temp folder, so test databases, recordings and exports all land there,
//   and it is removed when the run ends, whatever happened inside it.
// - Python writes no __pycache__ folders into the repository.
// - On GitHub Actions, failures are also reported as annotations on the commit.
// Arguments go to node --test, e.g. `npm test -- tests/masterBankSync.test.js`.
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const base = process.env.BP_TEST_TMP || os.tmpdir();
fs.mkdirSync(base, { recursive: true });
const runDir = fs.mkdtempSync(path.join(base, "bp-test-run-"));

const env = {
  ...process.env,
  NODE_ENV: "test",
  TMPDIR: runDir,
  TMP: runDir,
  TEMP: runDir,
  PYTHONDONTWRITEBYTECODE: "1"
};

const args = ["--test"];
// `--bench` (npm run bench): the speed floors are checked too, one test file at a time (tests/helpers/bench.js).
const userArgs = process.argv.slice(2);
if (userArgs.includes("--bench")) {
  env.BP_BENCH = "1";
  args.push("--test-concurrency=1");
}
if (process.env.GITHUB_ACTIONS === "true") {
  args.push(
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=./tests/reporters/github-annotations.js",
    "--test-reporter-destination=stdout"
  );
}
args.push(...userArgs.filter((a) => a !== "--bench"));

let removed = false;
function removeRunDir() {
  if (removed) return;
  removed = true;
  try {
    fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    console.warn(`[run-tests] could not remove ${runDir}: ${err.message}`);
  }
}

const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", (err) => {
  console.error(`[run-tests] could not start node --test: ${err.message}`);
  removeRunDir();
  process.exit(1);
});
child.on("exit", (code, signal) => {
  removeRunDir();
  process.exit(code === null ? (signal ? 1 : 0) : code);
});
