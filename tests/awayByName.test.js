// Who is away, by name, for the coordinators (2026-12-07). A singer says in My Hub ("Away on a Thursday?") which
// Thursdays they will be away; the session console lists them for its date ("Away that day", the active ones, A to
// Z), and the Singers page tags each one away on a Thursday still to come ("Away 13 Mar +1"), with a filter.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const csrfOf = (html) => {
  const m = String(html).match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || String(html).match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
};

async function superAdmin() {
  const agent = request.agent(app).set("X-Forwarded-For", "10.89.0.1");
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username: process.env.SUPER_ADMIN_USER, password: process.env.SUPER_ADMIN_PASS, _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  return agent;
}

async function singer(name, away, fields = {}) {
  const Singer = require("../models/Singer");
  const row = await Singer.create({ name, gender: "Female", failed_attempts: 0, unavailable_dates: JSON.stringify(away), ...fields });
  require("../services/catalogCache").invalidateSingerCache();
  return row;
}

// The part of a page from a hook to the end of its element.
function part(html, startMark, endMark) {
  const at = html.indexOf(startMark);
  assert.ok(at !== -1, `${startMark} is on the page`);
  return html.slice(at, html.indexOf(endMark, at));
}

test("Away by name: the session console lists who said they will be away that day, the active ones, A to Z", async () => {
  const DAY = "2031-03-13";
  await singer("Away Zed Singer", [DAY]);
  await singer("Away Amy Singer", ["2031-03-20", DAY]);
  await singer("Away Resting Singer", [DAY], { is_active: false });
  await singer("Away Other Day Singer", ["2031-03-20"]);
  const agent = await superAdmin();

  const page = await agent.get(`/admin/date/${DAY}`);
  assert.equal(page.status, 200);
  const card = part(page.text, 'data-testid="console-away"', "</section>");
  assert.match(card, /Away that day/);
  assert.match(card, /2 singers said in My Hub they would be away/);
  assert.ok(card.indexOf("Away Amy Singer") !== -1 && card.indexOf("Away Amy Singer") < card.indexOf("Away Zed Singer"), "A to Z");
  assert.doesNotMatch(card, /Resting|Other Day/, "not someone not singing these days, not another day's");

  const none = await agent.get("/admin/date/2031-04-03");
  assert.match(part(none.text, 'data-testid="console-away"', "</section>"), /No singer said they would be away/);
});

test("Away by name: the Singers page tags a singer away on a coming Thursday, and filters them", async () => {
  await singer("Tag Away Singer", ["2020-01-02", "2031-03-20", "2031-03-13"]);
  await singer("Tag Past Singer", ["2020-01-02"]);
  const agent = await superAdmin();

  const page = await agent.get("/admin/singers");
  assert.equal(page.status, 200);
  const away = part(page.text, 'data-name="tag away singer"', "</li>");
  assert.match(away, /data-away="yes"/);
  assert.match(away, /title="Away, as they said in My Hub: 13 Mar, 20 Mar" data-testid="singer-away">[\s\S]*?Away 13 Mar \+1<\/span>/);
  const past = part(page.text, 'data-name="tag past singer"', "</li>");
  assert.match(past, /data-away="no"/);
  assert.doesNotMatch(past, /singer-away/, "a Thursday gone by is not shown");
  assert.match(page.text, /data-filter="away"[^>]*>Away soon \d+</);
  const script = fs.readFileSync(path.join(__dirname, "..", "public", "js", "admin-singers.js"), "utf8");
  assert.match(script, /filter === "away" && away/);
});
