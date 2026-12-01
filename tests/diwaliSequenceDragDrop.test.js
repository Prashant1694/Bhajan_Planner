const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const editor = fs.readFileSync(path.join(__dirname, "../views/diwali/sequence-editor.ejs"), "utf8");
// The editor's behaviour and styles (redesign R4.6): its own script file and the Diwali page sheet on Sandhya.
const script = fs.readFileSync(path.join(__dirname, "../public/js/diwali-sequence.js"), "utf8");
const styles = fs.readFileSync(path.join(__dirname, "../public/css/sandhya/pages/diwali.css"), "utf8");
const service = fs.readFileSync(path.join(__dirname, "../services/diwaliService.js"), "utf8");
// The SQLite connection settings are checked at runtime in sqliteSettings.test.js.

test("Diwali sequence editor exposes a touch-friendly drag handle for every bhajan", () => {
  assert.match(editor, /class="sequence-drag-handle" aria-label="Drag to move: /);
  assert.match(editor, /data-entry-id="<%= e\.id %>"/);
  assert.match(editor, /data-seq-id="<%= seq\.id %>"/);
  assert.match(styles, /\.sequence-drag-handle[\s\S]*?touch-action:\s*none/);
});

test("Diwali sequence drag supports same-list reorder and cross-sequence moves", () => {
  assert.match(script, /addEventListener\("pointerdown"/);
  assert.match(script, /addEventListener\(\s*"pointermove"/);
  assert.match(script, /addEventListener\("pointerup"/);
  assert.match(script, /\/admin\/diwali\/sequence\/save-order/);
  assert.match(script, /\/admin\/diwali\/sequence\/move-entry/);
  assert.match(script, /targetOrder/);
  assert.match(script, /pointercancel/);
  assert.match(editor, /<script src="\/js\/diwali-sequence\.js\?v=\d+"><\/script>/);
  assert.doesNotMatch(editor, /<script>|\son[a-z]+=|\sstyle="/, "no inline script, handler or style");
});

test("Diwali sequence editor provides a desktop table view with matching draggable entries", () => {
  assert.match(editor, /data-sequence-view="cards"/);
  assert.match(editor, /data-diwali-seq-action="view" data-sequence-view-button="table"/);
  assert.match(script, /case "view":\s*setDiwaliSequenceView\(/);
  assert.match(editor, /class="sequence-view-cards"/);
  assert.match(editor, /class="sequence-view-table"/);
  assert.match(editor, /class="sequence-entries-list sequence-table-body"/);
  assert.match(editor, /class="sequence-entry-card sequence-table-row"/);
  assert.match(script, /syncCardAndTableLists/);
  assert.match(styles, /data-sequence-view="table".*sequence-view-cards/s);
  assert.match(styles, /sequence-table-body\.sequence-entries-list/);
});

test("Diwali drag auto-scrolls the page's scroller when the pointer reaches its edges", () => {
  assert.match(script, /autoScrollWhileDragging/);
  // The admin pages scroll inside their frame (#adminMain, or .page-body on a phone): that box scrolls, else the window.
  assert.match(script, /drag\.scroller\.scrollBy\(\{ top: scrollDelta/);
  assert.match(script, /window\.scrollBy\(\{ top: scrollDelta/);
  assert.match(script, /requestAnimationFrame\(autoScrollWhileDragging\)/);
  assert.match(script, /cancelAnimationFrame/);
});

test("Diwali sequence order writes acquire an immediate SQLite transaction", () => {
  const reorder = service.slice(
    service.indexOf("async function updateSequenceEntriesOrder("),
    service.indexOf("async function moveEntryToAnotherSequence(")
  );
  const move = service.slice(
    service.indexOf("async function moveEntryToAnotherSequence("),
    service.indexOf("async function getManualSequencePool(")
  );
  assert.match(reorder, /sequelize\.transaction\(\{ type: Transaction\.TYPES\.IMMEDIATE \}\)/);
  assert.match(move, /sequelize\.transaction\(\{ type: Transaction\.TYPES\.IMMEDIATE \}\)/);
});

test("Diwali sequence drag has visible dragging and saved states", () => {
  assert.match(styles, /\.sequence-entry-card\.is-dragging/);
  assert.match(styles, /\.sequence-entry-card\.is-drop-saved/);
});

test("Diwali cross-sequence drops persist the requested insertion position", () => {
  const moveFunction = service.slice(
    service.indexOf("async function moveEntryToAnotherSequence("),
    service.indexOf("async function assignSequenceDate")
  );
  assert.match(moveFunction, /targetIds\.splice\(insertAt, 0, sourceEntryId\)/);
  assert.match(moveFunction, /persistSequenceOrder\(sourceSequence\.id, sourceNextIds, transaction\)/);
  assert.match(moveFunction, /persistSequenceOrder\(targetSequence\.id, targetIds, transaction, \{ updateSequenceId: true \}\)/);
  assert.match(moveFunction, /Number\(sourceSequence\.id\) === Number\(targetSequence\.id\)/);
  assert.match(moveFunction, /Sequences can only be edited within the selected Diwali event/);
});
