// node --test reporter for GitHub Actions (added by scripts/run-tests.js when GITHUB_ACTIONS=true):
// every failing test becomes an error annotation on the commit, with its file and line, so a red
// run can be read from the checks list without opening the job log.
"use strict";

const path = require("node:path");
const { fileURLToPath } = require("node:url");

const escapeData = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (s) => escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

function relativeFile(file) {
  const abs = file.startsWith("file:") ? fileURLToPath(file) : file;
  return path.relative(process.cwd(), abs).split(path.sep).join("/");
}

module.exports = async function* githubAnnotations(source) {
  for await (const event of source) {
    if (event.type !== "test:fail") continue;
    const { name, details, file, line } = event.data;
    const error = details && details.error;
    // A parent test that failed only because one of its subtests did adds nothing.
    if (error && error.failureType === "subtestsFailed") continue;
    const cause = (error && error.cause) || error;
    const message = cause && cause.message ? cause.message : String(cause || "failed");
    const props = [];
    if (file) props.push(`file=${escapeProperty(relativeFile(file))}`);
    if (line) props.push(`line=${line}`);
    props.push(`title=${escapeProperty(name)}`);
    // GitHub keeps about 4,000 characters of an annotation; failure details usually come last.
    const shown = message.length > 4000 ? `${message.slice(0, 700)}\n…\n${message.slice(-3200)}` : message;
    yield `::error ${props.join(",")}::${escapeData(shown)}\n`;
  }
};
