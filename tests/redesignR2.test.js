// Redesign R2: the singer core screens on Sandhya. Rendered with the app shell on (BP_TEST_SHELL), as the app shows
// them, and checked for their parts, their words, and that they keep to the rules: no inline handler or style, the
// hooks the browser checks use (tests/e2e/testids.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

process.env.BP_TEST_SHELL = "1";

let app;

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

// The page in its pane: from the fragment's root to the end of the panes (the frame around it is not the page's).
function pageOf(html) {
  const start = html.indexOf('<div class="shell-fragment-root"');
  const end = html.lastIndexOf("</main>");
  assert.ok(start > 0 && end > start, "the page is in a pane");
  return html.slice(start, end);
}

function markupOf(page) {
  // Its markup without its script (a script may build markup, but it is not the page's own).
  return page.replace(/<script[\s\S]*?<\/script>/g, "");
}

test("R2.1: the welcome screen: Swami on the evening sky, the name, then the PIN pad", async () => {
  const res = await request(app).get("/singer/login");
  assert.equal(res.status, 200);
  const page = pageOf(res.text);
  assert.match(page, /<div class="sd-chrome sd-page sd-signin" data-singer-login-root id="sl_[a-z0-9]+_root">/);
  assert.match(page, /<section class="sd-sky sd-signin__hero" aria-labelledby="sl_[a-z0-9]+_title">/);
  assert.match(page, /<h1 class="sd-title-1" id="sl_[a-z0-9]+_title">Bhajan Planner<\/h1>/);

  // Swami's photo with the alt text from its credits, in the first view; the mandir and the lotus are drawn.
  const { photo } = require("../services/photoCredits");
  assert.ok(page.includes(`alt="${photo("brindavan").alt}"`));
  assert.match(page, /<source type="image\/avif" srcset="\/images\/swami\/brindavan-320\.avif 320w, /);
  assert.match(page, /class="sd-hero-art__photo"[^>]+fetchpriority="high"/);
  assert.equal((page.match(/<svg class="sd-hero-art__(mandir|lotus)" viewBox="[^"]+" aria-hidden="true" focusable="false">/g) || []).length, 2);

  // The name, then the pad: ten digits, a delete key with a name, four dots, a status for screen readers.
  assert.match(page, /<select class="sd-select" id="sl_[a-z0-9]+_singerSelect" data-role="singer-select" data-testid="signin-name" required>/);
  assert.match(page, /<option value="">Choose your name<\/option>/);
  assert.equal((page.match(/<button type="button" class="sd-pad__key" data-digit="\d">/g) || []).length, 10);
  assert.match(page, /data-pin-back><svg[^>]+aria-label="Delete the last number"/);
  assert.equal((page.match(/<span class="sd-pin__dot"><\/span>/g) || []).length, 4);
  assert.match(page, /data-pin data-length="4" data-role="pin-box" data-testid="signin-pad" tabindex="-1"/);
  assert.match(page, /<p class="sd-visually-hidden" aria-live="polite" data-pin-status><\/p>/);
  assert.match(page, /data-role="pin-section" hidden>/, "the pad waits for a name");
  assert.match(page, /data-role="setup-group" hidden>/);
  assert.match(page, /data-role="setup-toggle">First time here\? I have a setup code</);
  assert.match(page, /data-role="login-submit-btn" disabled>Choose your name to continue</);
  assert.match(page, /Ask a bhajan coordinator: they can give you a new setup code\./);

  const markup = markupOf(page);
  assert.doesNotMatch(markup, /\son[a-z]+=/, "no inline handlers");
  assert.doesNotMatch(markup, /\sstyle="/, "no inline styles");
  assert.doesNotMatch(markup, /Singer Verification|Search or Select|&mdash;/, "plain words");
});

test("R2.1: the script signs in on four numbers, sends a first PIN twice with the setup code, never asks whether a name has a PIN", async () => {
  const page = pageOf((await request(app).get("/singer/login")).text);
  const script = page.slice(page.indexOf("<script>"));
  assert.match(script, /pinBox\.addEventListener\('bp:pin'/);
  assert.match(script, /body\.setup_code = setupCode;\s*body\.confirm_pin = confirmPinVal;/);
  assert.match(script, /localStorage\.getItem\('bp_singer_id'\)/, "welcome back: the name used on this device last");
  assert.doesNotMatch(script, /hasPin|\/pin-status/, "no request that tells whether a name has a PIN");
});

test("R2.1: after 90 days it says why the PIN is asked again; the tab's title is plain", async () => {
  const res = await request(app).get("/singer/login?expired=true");
  assert.match(pageOf(res.text), /<p class="sd-signin__note" role="status">.*It has been 90 days since you last typed your PIN on this device\./s);
  assert.match(res.text, /<title>Sign in<\/title>/);
});
