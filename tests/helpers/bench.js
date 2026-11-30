// Speed floors are checked only in `npm run bench` (BP_BENCH=1, one test file at a time). In `npm test` the test
// files run in parallel, and on a 2-core CI machine a timing floor can fail for reasons that have nothing to do
// with the code (audit P8.2). The correctness checks around them run in both.
const assert = require("node:assert/strict");

const BENCH = process.env.BP_BENCH === "1";

function speedFloor(ok, message) {
  if (BENCH) assert.ok(ok, message);
}

module.exports = { BENCH, speedFloor };
