// Redesign R0.7: every data-testid the browser checks rely on (tests/e2e/testids.js) is still in the file that
// renders it, so a rebuilt page that loses one fails here, in seconds, rather than in the smoke test.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const TEST_IDS = require("./e2e/testids");

const ROOT = path.join(__dirname, "..");

test("R0.7: each browser-check hook is in the file that renders it", () => {
  const missing = [];
  for (const [id, file] of Object.entries(TEST_IDS)) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    // Written out, set by a script, or (the app's tabs, services/appTabs.js) given in the list a template builds them from.
    const forms = [`data-testid="${id}"`, `dataset.testid = "${id}"`, `testid: '${id}'`, `testid: "${id}"`];
    if (!forms.some((form) => text.includes(form))) missing.push(`${id} (${file})`);
  }
  assert.deepEqual(missing, []);
});

test("R0.7: the smoke test finds the redesigned parts only through the hooks", () => {
  const smoke = fs.readFileSync(path.join(ROOT, "tests", "e2e", "smoke.js"), "utf8");
  // Today's ids and classes of the parts the redesign replaces; the smoke test reaches them by data-testid.
  const old = [
    "tab-btn-", "shellLivePill", "shellReportBtn", "shellThemeToggle", "shellNotifBtn", "shellTopHeader",
    "shellDetailSheet", "shellDetailBody", ".deity-card", "bhajanTitleInput", "bhajanSuggestions", ".bhajan-suggestion",
    "scaleInput", "preSubmitBtn", "confirmSubmitModal", "confirmBtn", "report-btn", "reportModal", "reportDescription",
    "submitReportBtn", "createdTicketCode", "card-details-arrow-btn", "quickLyricsModal"
  ];
  const used = old.filter((s) => smoke.includes(s));
  assert.deepEqual(used, []);
  for (const m of smoke.matchAll(/tid\(\s*"([a-z0-9-]+)"/g)) assert.ok(m[1] in TEST_IDS, `smoke.js uses an unknown hook: ${m[1]}`);
});
