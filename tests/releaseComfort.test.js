// Release plan S7c: comfort for singers. Larger text on this phone (My Hub, or the bell's sheet for a visitor),
// applied before the first paint; the sign-in page narrows a long list of names as letters are typed and lets a singer
// who forgot their PIN ask the coordinators for a new one; a bulletin's links, e-mail addresses and phone numbers
// are tappable.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");
const { setupTestDb } = require("./setup");

// The pages in the app's frame (the bell's sheet is part of it): app.js renders it in tests only when asked.
process.env.BP_TEST_SHELL = "1";

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const ROOT = path.join(__dirname, "..");
const csrfOf = (html) => (String(html).match(/name="csrf-token"\s+content="([^"]+)"/i) || [])[1] || "";

// A page in a fake browser, as tests/sandhyaTheme.test.js makes one: what theme-init.js does on load.
function fakePage(stored = null) {
  const theme = require("../public/js/ui/theme-init.js");
  const attrs = {};
  const store = () => {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  };
  const win = {
    location: { search: "" },
    localStorage: store(),
    sessionStorage: store(),
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: {
      documentElement: { setAttribute: (k, v) => (attrs[k] = v), classList: { add() {}, remove() {} } },
      querySelector: () => null,
      addEventListener: () => {}
    }
  };
  if (stored) win.localStorage.setItem("bp-text-size", stored);
  theme.boot(win);
  return { win, attrs };
}

test("S7c: larger text is this phone's choice, put on the page before the first paint", () => {
  assert.equal(fakePage().attrs["data-text-size"], "normal");
  assert.equal(fakePage("large").attrs["data-text-size"], "large");
  assert.equal(fakePage("huge").attrs["data-text-size"], "normal", "an unknown value is normal");

  const page = fakePage();
  assert.equal(page.win.BPTheme.setTextSize("larger"), "larger");
  assert.equal(page.attrs["data-text-size"], "larger");
  assert.equal(page.win.localStorage.getItem("bp-text-size"), "larger");
  assert.equal(page.win.BPTheme.textSize(), "larger");
  page.win.BPTheme.setTextSize("normal");
  assert.equal(page.attrs["data-text-size"], "normal");
  assert.equal(page.win.localStorage.getItem("bp-text-size"), null, "normal is not stored");
});

test("S7c: Large and Larger make the body text and the small text bigger, step by step", () => {
  const css = fs.readFileSync(path.join(ROOT, "public/css/sandhya/tokens.css"), "utf8");
  const size = (block, token) => Number((block.match(new RegExp(`--sd-text-${token}:\\s*([\\d.]+)px`)) || [])[1]);
  const base = css.slice(css.indexOf(":root {"));
  const large = (css.match(/html\[data-text-size="large"\] \{([^}]+)\}/) || [])[1] || "";
  const larger = (css.match(/html\[data-text-size="larger"\] \{([^}]+)\}/) || [])[1] || "";
  for (const token of ["xs", "sm", "md", "lg"]) {
    assert.ok(size(large, token) > size(base, token), `large ${token}`);
    assert.ok(size(larger, token) > size(large, token), `larger ${token}`);
  }
});

test("S7c: My Hub has the text size switch; a visitor finds it in the bell's sheet", async () => {
  const bcrypt = require("bcrypt");
  const Singer = require("../models/Singer");
  const singer = await Singer.create({ name: "S7c Reader", gender: "Female", pin: await bcrypt.hash("6131", 10), pin_set_at: new Date(), failed_attempts: 0 });
  require("../services/catalogCache").invalidateSingerCache();

  const visitor = request.agent(app).set("X-Forwarded-For", "10.78.0.1");
  const home = await visitor.get("/");
  assert.match(home.text, /data-testid="text-size-sheet"/, "in the bell's sheet for a visitor");
  const page = await visitor.get("/singer/login");
  const res = await visitor.post("/api/singer/login").set("X-CSRF-Token", csrfOf(page.text)).send({ singer_id: singer.id, pin: "6131" });
  assert.equal(res.status, 200);
  const hub = await visitor.get("/my-hub");
  assert.match(hub.text, /data-testid="hub-text-size"/);
  const box = (hub.text.match(/<div class="sd-segmented sd-lang__options"[^>]*data-text-switch[^>]*>([\s\S]*?)<\/div>/) || [])[1] || "";
  assert.deepEqual([...box.matchAll(/value="([a-z]+)"/g)].map((m) => m[1]), ["normal", "large", "larger"]);
  assert.match(box, /value="normal" checked/);
  assert.doesNotMatch(hub.text, /data-testid="text-size-sheet"/, "a singer has it in My Hub");
});

test("S7c: the sign-in page can narrow the names and ask for a new PIN; the request reaches the coordinators once a day", async () => {
  const BhajanReport = require("../models/BhajanReport");
  const Singer = require("../models/Singer");
  const singer = await Singer.create({ name: "S7c Forgetful", gender: "Male", pin: "x", pin_set_at: new Date(), failed_attempts: 0 });

  const agent = request.agent(app).set("X-Forwarded-For", "10.78.1.1");
  const page = await agent.get("/singer/login");
  assert.match(page.text, /data-testid="signin-find"[^>]*hidden/, "the box shows only with the script, for a long list");
  assert.match(page.text, /data-testid="signin-pin-reset"/);
  const csrf = csrfOf(page.text);
  const ask = (body) => agent.post("/api/singer/pin-reset-request").set("X-CSRF-Token", csrf).send(body);

  assert.equal((await ask({})).status, 400, "a name first");
  assert.equal((await ask({ singer_id: 99999999 })).status, 400);

  const first = await ask({ singer_id: singer.id });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.match(first.body.message, /reached the coordinators/);
  const tickets = await BhajanReport.findAll({ where: { singer_id: singer.id }, raw: true });
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].report_type, "general");
  assert.equal(tickets[0].bhajan_title, "PIN reset for S7c Forgetful");
  assert.deepEqual(JSON.parse(tickets[0].categories), ["account_notif"]);
  assert.equal(tickets[0].status, "pending");

  const again = await ask({ singer_id: singer.id });
  assert.equal(again.body.already, true);
  assert.equal(await BhajanReport.count({ where: { singer_id: singer.id } }), 1, "one a day");

  // A few an hour from one network.
  let last = null;
  for (let i = 0; i < 6; i++) last = await ask({ singer_id: singer.id });
  assert.equal(last.status, 429);
});

test("S7c: a bulletin's links, e-mail addresses and phone numbers are tappable; the rest stays escaped", async () => {
  const { linkify } = require("../services/textLinks");
  const { formatContent } = require("../controllers/bulletinController");
  const html = formatContent(
    "Details: https://example.org/a?b=1&c=2.\nCall 98765 43210 or +91 98765-43210, the office 079-23232323.\nMail sai@example.org; www.example.org/events)\n<script>alert(1)</script>"
  );
  assert.ok(html.includes('<a href="https://example.org/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">https://example.org/a?b=1&amp;c=2</a>.'), html);
  assert.ok(html.includes('<a href="tel:9876543210">98765 43210</a>'));
  assert.ok(html.includes('<a href="tel:+919876543210">+91 98765-43210</a>'));
  assert.ok(html.includes('<a href="tel:07923232323">079-23232323</a>'));
  assert.ok(html.includes('<a href="mailto:sai@example.org">sai@example.org</a>'));
  assert.ok(html.includes('<a href="https://www.example.org/events" target="_blank" rel="noopener noreferrer">www.example.org/events</a>)'));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.equal((html.match(/<br>/g) || []).length, 3);

  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  assert.equal(linkify("On 2026-12-10 at 7:30, pin 382010, 1234567890123.", esc), "On 2026-12-10 at 7:30, pin 382010, 1234567890123.", "dates and numbers are not phones");
  assert.equal(linkify('javascript:alert(1) https://x.org/"onmouseover=1', esc), 'javascript:alert(1) <a href="https://x.org/" target="_blank" rel="noopener noreferrer">https://x.org/</a>&quot;onmouseover=1');

  const Bulletin = require("../models/Bulletin");
  const b = await Bulletin.create({ title: "S7c Links", content: "Call 98765 43210.", category: "event", status: "published", published_at: new Date() });
  const res = await request(app).get(`/bulletins/${b.id}`);
  assert.equal(res.status, 200);
  assert.ok(res.text.includes('<a href="tel:9876543210">98765 43210</a>'));
});
