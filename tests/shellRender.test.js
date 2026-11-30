// Redesign R0.7: a unit test can render a page inside the app shell. Tests normally render pages without it
// (NODE_ENV=test switches the wrapper off); BP_TEST_SHELL=1 turns it back on for this file, so the shell the redesign
// replaces (R1) has unit tests too.
process.env.BP_TEST_SHELL = "1";

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

test("R0.7: a shell route is rendered inside the shell, with its page in the active pane", async () => {
  const home = await request(app).get("/");
  assert.equal(home.status, 200);
  assert.match(home.text, /id="shellViewport"/, "the shell is there");
  assert.match(home.text, /<section id="pane-home" class="shell-pane active-pane"/, "Home is the active pane");
  assert.match(home.text, /<section id="pane-bank" class="shell-pane" aria-label="Songbook" aria-hidden="true"/, "the Songbook pane is there, not active");

  const songbook = await request(app).get("/master-bank");
  assert.equal(songbook.status, 200);
  assert.match(songbook.text, /<section id="pane-bank" class="shell-pane active-pane"/, "the Songbook is the active pane");
});

test("R0.7: a page outside the shell and a fragment request are not wrapped", async () => {
  const login = await request(app).get("/admin-login");
  assert.equal(login.status, 200);
  assert.doesNotMatch(login.text, /id="shellViewport"/, "the admin sign-in has no shell");

  const fragment = await request(app).get("/plan-view").set("X-App-Shell", "1");
  assert.equal(fragment.status, 200);
  assert.doesNotMatch(fragment.text, /id="shellViewport"/, "a fragment request gets the fragment only");
  assert.match(fragment.text, /class="shell-fragment-root"/);
});
