// Two faults an iPhone user reported on 2026-12-26: the PIN was asked for again at every tap on My Hub, and a sheet
// opened over the app with no way back. The browser smoke test plays both; here are the parts that hold them up.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const csrfOf = (html) => (String(html).match(/name="csrf-token"\s+content="([^"]+)"/i) || [])[1] || "";

test("the sign-in page is for someone not signed in: a signed-in singer goes on, never back to the PIN", async () => {
  const singer = request.agent(app).set("X-Forwarded-For", "10.78.0.1");
  const page = await singer.get("/singer/login?redirect=%2Fbhajan%2F2");
  assert.equal(page.status, 200);
  assert.match(page.text, /data-testid="signin-pad"/);
  const ok = await singer.post("/api/singer/login").set("X-CSRF-Token", csrfOf(page.text)).send({ singer_id: 1, pin: "1234" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));

  const leadsTo = async (address, inApp) => {
    const res = await (inApp ? singer.get(address).set("X-App-Shell", "1") : singer.get(address));
    assert.equal(res.status, 302, address);
    return res.headers.location;
  };
  assert.equal(await leadsTo("/singer/login"), "/my-hub");
  assert.equal(await leadsTo("/singer/login?redirect=%2Fbhajan%2F2"), "/bhajan/2");
  // The app asks for My Hub's tab: it gets My Hub, wherever the sign-in was to lead.
  assert.equal(await leadsTo("/singer/login?redirect=%2Fbhajan%2F2", true), "/my-hub");
  // Never in a circle, out by accident, or to another site.
  assert.equal(await leadsTo("/singer/login?redirect=%2Fsinger%2Flogin"), "/my-hub");
  assert.equal(await leadsTo("/singer/login?redirect=%2Fsinger%2Flogout"), "/my-hub");
  assert.equal(await leadsTo("/singer/login?redirect=%2F%2Fevil.example"), "/my-hub");
});

test("the app: a tab forgets the sign-in page once someone signed in, and keeps no page asked for before that", () => {
  const router = read("public/js/app-shell-router.js");
  const onAuthChange = router.slice(router.indexOf("function onAuthChange("), router.indexOf("function onAuthChange(") + 3000);
  assert.match(onAuthChange, /invalidateFragmentCache\(\);\s*if \(signedIn\) leaveSignInPages\(\);/);
  assert.match(router, /function invalidateFragmentCache\(\) \{\s*cacheEpoch \+= 1;/);
  // Every place that keeps a fetched page looks at it.
  const keeps = router.split("fragmentCache.set(").length - 1;
  const looks = router.split(/epoch [!=]== cacheEpoch/).length - 1;
  assert.ok(looks >= keeps, `${keeps} places keep a page, ${looks} check when it was asked for`);
});

test("every page with a sheet can open the sheet window, and the phone's Back closes it", async () => {
  // The link check is on every page; the window comes with the first sheet opened (tests/budgets.test.js).
  for (const frame of ["views/app-shell.ejs", "views/layouts/main.ejs"]) assert.match(read(frame), /\/js\/native-ui\.js\?v=/, frame);
  const parts = [...read("public/js/native-ui.js").matchAll(/"(\/(?:js|css)\/[^"]*reader[^"]*)"/g)].map((m) => m[1]);
  assert.equal(parts.length, 2, String(parts));
  for (const part of parts) {
    assert.equal((await request(app).get(part)).status, 200, part);
    assert.ok(read("public/sw.js").includes(`"${part}"`), `${part} is stored on the phone ahead`);
  }
  const router = read("public/js/app-shell-router.js");
  const dialogs = /const OPEN_DIALOGS = \[([^\]]+)\]/.exec(router)[1];
  for (const name of ["sd-sheet", "sd-dialog", "sd-sing", "sd-reader"]) assert.ok(dialogs.includes(`"${name}"`), name);
  assert.match(router, /const OVERLAY_SELECTOR = "[^"]+" \+ OPEN_DIALOGS;/);
  // Each sheet is reached by a plain link to /sheets/: the window takes those over on a phone, a computer opens them.
  for (const view of ["views/bhajan-details.ejs", "views/plan-view.ejs", "views/partials/archive-row.ejs", "views/admin-session-view.ejs"]) {
    assert.match(read(view), /\/sheets\//, view);
  }
});

test("the PDF reader the window uses is here, served as a script, with its licence; its worker is kept like a script", async () => {
  const folder = (/const LIBRARY = "\/(js\/vendor\/pdfjs-[\d.]+\/)"/.exec(read("public/js/ui/sheet-reader.js")) || [])[1];
  assert.ok(folder, "the reader's folder");
  assert.match(read(`public/${folder}LICENSE`), /Apache License/);
  const version = /pdfjs-([\d.]+)\//.exec(folder)[1];
  for (const file of ["pdf.min.mjs", "pdf.worker.min.mjs"]) {
    const res = await request(app).get(`/${folder}${file}?v=1`);
    assert.equal(res.status, 200, file);
    // (nosniff is on: a script of another type would not run.)
    assert.match(res.headers["content-type"], /^(application|text)\/javascript/, file);
    assert.ok(read(`public/${folder}${file}`).includes(`pdfjsVersion = ${version}`), `${file} is ${version}`);
  }
  const csp = (await request(app).get("/about")).headers["content-security-policy"];
  assert.match(csp, /worker-src 'self'/);
  // A bhajan's page fetches the two files ahead at the window's own addresses, and one kept copy answers both.
  const [window, page] = ["public/js/ui/sheet-reader.js", "public/js/bhajan-page.js"].map(read);
  assert.ok(page.includes(`const READER = "/${folder}";`));
  for (const file of ["pdf.min.mjs", "pdf.worker.min.mjs"]) assert.ok(page.includes(`"${file}"`) && window.includes(`LIBRARY + "${file}" + version`), file);
  assert.match(window, /const version = "\?v=1" \+ /);
  assert.match(page, /fetch\(READER \+ file \+ "\?v=1", /);
  assert.match(read("public/sw.js"), /const asset = \["style", "script", "worker"\]\.includes\(request\.destination\) \|\| url\.pathname\.startsWith\("\/js\/vendor\/"\);\s*if \(asset && url\.searchParams\.has\("v"\)\) \{/);
});
