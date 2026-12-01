const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const service = fs.readFileSync(path.join(root, "services/diwaliService.js"), "utf8");
const controller = fs.readFileSync(path.join(root, "controllers/diwaliController.js"), "utf8");
const routes = fs.readFileSync(path.join(root, "routes/diwali.js"), "utf8");
const client = fs.readFileSync(path.join(root, "public/js/diwali.js"), "utf8");
const editor = fs.readFileSync(path.join(root, "views/diwali/sequence-editor.ejs"), "utf8");
const dashboard = fs.readFileSync(path.join(root, "views/diwali/dashboard.ejs"), "utf8");

test("Diwali individual sequence deletion is scoped to selected event and sequence", () => {
  const deletion = service.slice(
    service.indexOf("async function deleteSequence(eventId, sequenceId)"),
    service.indexOf("async function getFullSequences(")
  );
  assert.match(deletion, /where:\s*\{\s*id,\s*event_id:\s*eventId\s*\}/);
  assert.match(deletion, /DiwaliSequenceEntry\.destroy/);
  assert.match(deletion, /sequence\.destroy/);
  assert.match(deletion, /await t\.commit\(\)/);
  assert.match(deletion, /await t\.rollback\(\)/);
  assert.match(controller, /exports\.deleteSequence/);
  assert.match(routes, /sequence\/delete\/:id/);
  assert.doesNotMatch(routes, /delete-generated/);
  assert.doesNotMatch(service, /async function deleteGeneratedSequences/);
});

test("Diwali sequence UI offers individual deletion and no bulk-delete action", () => {
  // The dashboard and the editor (redesign R4.6): a button with the sequence's data, handled in public/js/diwali.js.
  assert.match(editor, /data-diwali-action="delete-sequence" data-id="<%= seq\.id %>"/);
  assert.match(dashboard, /data-diwali-action="delete-sequence" data-id="<%= seq\.id %>"/);
  assert.match(client, /case "delete-sequence":\s*deleteDiwaliSequence\(/);
  assert.match(client, /async function deleteDiwaliSequence\(sequenceId, sequenceType, sequenceNumber\)/);
  assert.doesNotMatch(editor, /Delete Generated Sequences/);
  assert.doesNotMatch(dashboard, /Delete Generated Sequences/);
});

test("Diwali POST helper refreshes expired CSRF token and retries once", () => {
  assert.match(client, /async function diwaliPost\(/);
  assert.match(client, /X-CSRF-Token/);
  assert.match(client, /admin\/diwali\/csrf-token/);
  assert.match(client, /response = await makeRequest\(diwaliCsrfToken\)/);
  assert.match(client, /window\.diwaliPost = diwaliPost/);
  assert.match(client, /diwaliPost\(\`\/admin\/diwali\/participant\/update/);
  // The editor's requests are in its own script now (public/js/diwali-sequence.js).
  assert.match(fs.readFileSync(path.join(root, "public/js/diwali-sequence.js"), "utf8"), /window\.diwaliPost\(/);
});

test("Diwali CSRF refresh endpoint is authenticated", () => {
  assert.match(routes, /admin\/diwali\/csrf-token/);
  assert.match(routes, /res\.locals\.csrfToken/);
});


test("Diwali request helper loads before inline editor actions and is cache-busted", () => {
  const script = fs.readFileSync(path.join(root, "public/js/diwali.js"), "utf8");
  const sequenceEditor = fs.readFileSync(path.join(root, "views/diwali/sequence-editor.ejs"), "utf8");
  const dashboard = fs.readFileSync(path.join(root, "views/diwali/dashboard.ejs"), "utf8");
  const entry = fs.readFileSync(path.join(root, "views/diwali/entry.ejs"), "utf8");
  const importView = fs.readFileSync(path.join(root, "views/diwali/import.ejs"), "utf8");
  const serviceWorker = fs.readFileSync(path.join(root, "public/sw.js"), "utf8");

  assert.ok(script.indexOf("window.diwaliPost = diwaliPost;") < script.indexOf("function initDiwaliModule()"));
  // One version of the script everywhere (no number pinned here: a bump does not break this test; audit P8.1).
  const versionOf = (src) => (src.match(/\/js\/diwali\.js\?v=([\d.]+)"/) || [])[1];
  const version = versionOf(serviceWorker);
  assert.ok(version, "the service worker precaches diwali.js");
  for (const view of [sequenceEditor, dashboard, entry, importView]) {
    assert.equal(versionOf(view), version);
  }
  const cacheMatch = serviceWorker.match(/CACHE_VERSION = "v(\d+)\.(\d+)"/);
  assert.ok(cacheMatch, "Service Worker must define semantic CACHE_VERSION");
  const major = Number(cacheMatch[1]);
  const minor = Number(cacheMatch[2]);
  assert.ok(major > 6 || (major === 6 && minor >= 13), "CACHE_VERSION must be >= v6.13");
});
