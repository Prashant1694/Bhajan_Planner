// Source-contract tests read the studio / DAW UI files together with the logic modules extracted from
// them (Phase 3), so moving code between these files doesn't break the contracts.
const fs = require("node:fs");
const path = require("node:path");

const JS_DIR = path.join(__dirname, "../../public/js");

const STUDIO_FILES = [
  "live-stream-studio.js",
  "live-stream-graph.js",
  "live-stream-broadcast.js",
  "live-stream-bridge-protocol.js",
  "live-stream-store.js",
  "live-stream-meters.js",
  "live-stream-ui-kit.js"
];

const DAW_FILES = [
  "live-stream-daw-ui.js",
  "live-stream-daw-media.js",
  "live-stream-export.js",
  "live-stream-export-sinks.js",
  "live-stream-ui-kit.js"
];

function readSet(files) {
  return files
    .map((f) => path.join(JS_DIR, f))
    .filter((p) => fs.existsSync(p))
    .map((p) => fs.readFileSync(p, "utf8"))
    .join("\n");
}

module.exports = {
  STUDIO_FILES,
  DAW_FILES,
  studioSource: () => readSet(STUDIO_FILES),
  dawSource: () => readSet(DAW_FILES)
};
