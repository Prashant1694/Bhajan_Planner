// Redesign R5: the Live Studio re-skin. The studio keeps its engine, its rules and its own channel colours; it takes
// Sandhya's type and neutral colours (checked in proAudioWorkstation.test.js), shows the free photo of Swami the app
// uses everywhere, folds its header by itself on the DAW tab and on a short screen, has no inline script or handler,
// and names every control. The page is rendered as a super admin gets it (no browser: nothing connects to a bridge).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n?/g, "\n");

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

function csrfOf(html) {
  const m = html.match(/name=["']csrf-token["']\s+content=["']([^"']+)["']/) || html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/);
  return m ? m[1] : "";
}

async function superAdmin() {
  const agent = request.agent(app).set("X-Forwarded-For", "10.51.0.1");
  const page = await agent.get("/admin-login");
  const res = await agent
    .post("/admin-login")
    .type("form")
    .send({ username: process.env.SUPER_ADMIN_USER, password: process.env.SUPER_ADMIN_PASS, _csrf: csrfOf(page.text) });
  assert.equal(res.status, 200);
  return agent;
}

test("R5: the studio page has no inline script or handler; its start-up data is a JSON block the studio reads", async () => {
  const agent = await superAdmin();
  const res = await agent.get("/admin/live-stream");
  assert.equal(res.status, 200);
  const html = res.text;
  const inline = [...html.matchAll(/<script\b([^>]*)>/g)].filter(([, attrs]) => !/\bsrc=/.test(attrs) && !/type="application\/json"/.test(attrs));
  assert.deepEqual(inline.map((m) => m[0]), [], "no inline script");
  assert.doesNotMatch(html, /<[a-z][^>]*\son[a-z]+=["']/i, "no inline handler");
  const boot = html.match(/<script type="application\/json" id="lsStudioBoot">([\s\S]*?)<\/script>/);
  assert.ok(boot, "the start-up data block");
  const data = JSON.parse(boot[1]);
  for (const key of ["sessionDate", "bhajans", "presets", "streamState", "r2Status"]) assert.ok(key in data, key);
  assert.match(html, /<script src="\/js\/live-stream-header-init\.js\?v=\d+"><\/script>/, "the header folds before the first paint");
  const studio = read("public/js/live-stream-studio.js");
  assert.match(studio, /document\.getElementById\("lsStudioBoot"\)/);
});

test("R5: Swami's photo is the free Brindavan cut-out, credited; the header folds by itself on the DAW tab and short screens", () => {
  const view = read("views/admin-live-stream.ejs");
  const css = read("public/css/live-stream-studio.css");
  assert.match(view, /<source type="image\/avif" srcset="\/images\/swami\/brindavan-320\.avif 320w, \/images\/swami\/brindavan-640\.avif 640w"/);
  assert.match(view, /alt="Sri Sathya Sai Baba in his orange robe, smiling, both hands raised" id="lsAuthenticSwamiImg"/);
  const credits = JSON.parse(read("public/images/swami/credits.json"));
  assert.ok(credits.photos.find((p) => p.id === "brindavan").usedOn.some((u) => /Live Studio/.test(u)), "credited as used in the studio");
  assert.match(css, /\.ls-studio-wrap:has\(#lsTabDawBtn\.is-active\) \.ls-header-art,/);
  assert.match(css, /@media \(max-height: 800px\) \{\s*\.ls-studio-wrap \{\s*--ls-header-h: 62px;/);
});

test("R5: every studio control is named: dials are drawings of their sliders, button sets are groups, fields have labels", () => {
  const view = read("views/admin-live-stream.ejs");
  assert.doesNotMatch(view, /role="tablist"/, "no tab list without tabs");
  assert.doesNotMatch(view, /role="slider"/, "a dial is not a second slider");
  for (const m of view.matchAll(/<svg class="ls-rotary-svg"[^>]*>/g)) assert.match(m[0], /aria-hidden="true"/, m[0]);
  const labelled = new Set([...view.matchAll(/<label[^>]*\bfor="([^"]+)"/g)].map((m) => m[1]));
  const bare = [];
  for (const m of view.matchAll(/<(input|select|textarea)\b((?:[^>%]|%(?!>)|<%[^%]*%>)*)>/g)) {
    const attrs = m[2];
    const id = (attrs.match(/\bid="([^"]+)"/) || [])[1];
    const type = (attrs.match(/type="([^"]+)"/) || [])[1];
    if (!id || ["hidden", "button", "submit", "file", "checkbox", "radio"].includes(type)) continue;
    if (/aria-label(ledby)?=/.test(attrs) || labelled.has(id)) continue;
    const before = view.slice(0, m.index);
    if (before.lastIndexOf("<label") > before.lastIndexOf("</label>")) continue;
    bare.push(id);
  }
  assert.deepEqual(bare, [], "fields without a name");
  // The same words on both channels: a screen reader hears which one.
  assert.match(view, /<label class="ls-slider-label" for="lsVocalTrim"><span class="sd-visually-hidden">Vocals: <\/span>Input Trim<\/label>/);
  assert.match(view, /<label class="ls-slider-label" for="lsInstTrim"><span class="sd-visually-hidden">Instruments: <\/span>Input Trim<\/label>/);
});

test("R5: one status strip (Engine, Broadcast, Recording, Upload) keeps every figure the studio script writes", () => {
  const view = read("views/admin-live-stream.ejs");
  const css = read("public/css/live-stream-studio.css");
  const strip = view.slice(view.indexOf('<div class="ls-status-strip" id="lsResourceStrip"'), view.indexOf('<div class="ls-warning-banner" id="lsStudioNotice"'));
  const groups = [...strip.matchAll(/<div class="ls-status-group" role="group" aria-label="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(groups, ["Engine", "Broadcast", "Recording", "Upload"]);
  for (const id of ["lsHwInfoPill", "lsResEngineLoad", "lsResXruns", "lsResHeap", "lsListenerChip", "lsListenerCount", "lsElapsedTime", "lsBytesSent", "lsResDiskFree", "lsResPendingUploads"]) {
    assert.ok(strip.includes(`id="${id}"`), id);
  }
  // On a narrow screen details go, never the whole strip (the free disk and the upload queue stay).
  assert.doesNotMatch(css, /\.ls-resource-strip\s*\{\s*display:\s*none/);
  assert.match(css, /\.ls-status-more \{\s*display: none;/);
});
