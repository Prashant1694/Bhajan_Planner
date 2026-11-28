// Browser studio scripts must not reference undefined variables. This caught real bugs: ending a
// broadcast called stopRecordingWorkflow out of scope (so the raw recording was never stopped), and
// a moved DAW helper still read a UI variable. Runs ESLint's no-undef rule over every studio script.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ESLint } = require("eslint");
const globals = require("globals");
const { STUDIO_FILES, DAW_FILES } = require("./helpers/studioSources");

const EXTRA = [
  "live-stream-recorder.js",
  "live-stream-r2-upload.js",
  "live-stream-export.js",
  "live-stream-daw-engine.js",
  "live-stream-dsp.js",
  "live-stream-fx-core.js",
  "live-stream-mixer.js",
  "live-stream-mix-engine.js",
  "live-stream-vst3.js",
  "live-stream-audio-editor.js",
  "live-stream-master-stream.js",
  "live-stream-schema.js",
  "live-stream-worklet.js",
  "live-stream-soundcheck.js",
  "live-stream-wav-utils.js",
  "live-stream-encoder-worker.js",
  "live-stream-bridge-socket-worker.js",
  "live-stream-session-journal.js",
  "live-stream-markers.js",
  "live-stream-quality-gate.js",
  "live-stream-finish-session.js",
  "live-stream-export-sinks.js",
  "live-stream-flac.js",
  "live-stream-flac-worker.js",
  "live-stream-containers.js",
  "live-stream-paged-pcm.js",
  "live-stream-parallel-mix.js",
  "live-stream-mix-worker.js",
  "live-stream-bridge-storage.js",
  "live-stream-daw-media.js"
];

test("studio browser scripts reference no undefined variables", async () => {
  const eslint = new ESLint({
    cwd: path.join(__dirname, ".."),
    overrideConfigFile: true,
    ignore: false,
    overrideConfig: {
      languageOptions: {
        ecmaVersion: "latest",
        sourceType: "script",
        globals: {
          ...globals.browser,
          ...globals.worker,
          module: "readonly",
          require: "readonly",
          sampleRate: "readonly",
          registerProcessor: "readonly",
          AudioWorkletProcessor: "readonly",
          lamejs: "readonly"
        }
      },
      rules: { "no-undef": "error" }
    }
  });
  const files = [...new Set([...STUDIO_FILES, ...DAW_FILES, ...EXTRA])]
    .map((f) => path.join("public/js", f))
    .filter((f) => fs.existsSync(path.join(__dirname, "..", f)));
  const results = await eslint.lintFiles(files);
  const problems = results.flatMap((r) =>
    r.messages.map((m) => `${path.basename(r.filePath)}:${m.line} ${m.message}`)
  );
  assert.deepEqual(problems, []);
  assert.ok(results.length >= 15, `linted ${results.length} files`);
});
