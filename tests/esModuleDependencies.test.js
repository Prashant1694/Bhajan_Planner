// web-push 4 and pdfkit 0.21 (through fontkit 3) are ES modules. The app loads them with import(), so it works on every
// Node 22, including the versions where require() cannot load an ES module (before 22.12; Railway's build does not
// pin the minor version). Each check loads the app's code in a process of its own.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { generateVapidKeys } = require("./helpers/vapidKeys");

const ROOT = path.join(__dirname, "..");
// Where Node can switch require() of ES modules off, it is off: nothing the app loads may need it.
const NO_REQUIRE_ESM = process.allowedNodeEnvironmentFlags.has("--no-experimental-require-module")
  ? ["--no-experimental-require-module"]
  : [];

function run(script, env = {}) {
  const r = spawnSync(process.execPath, [...NO_REQUIRE_ESM, "-e", script], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "test", VAPID_SUBJECT: "mailto:test@example.com", ...env },
    encoding: "utf8",
    timeout: 60000
  });
  assert.equal(r.status, 0, r.stderr);
  return { ...JSON.parse(r.stdout.trim().split("\n").pop()), stderr: r.stderr };
}

// One send to a subscription without keys: web-push refuses it before any network request, which shows that it
// loaded and was reached; a send without valid VAPID keys never gets that far.
const SEND = `
const n = require("./services/notificationService");
n.pushSender
  .sendNotification({ endpoint: "https://127.0.0.1:9/push" }, "x", { timeout: 1000 })
  .then(() => "sent", (err) => err.message)
  .then((outcome) => {
    console.log(JSON.stringify({ configured: n.isVapidConfigured(), outcome }));
    process.exit(0);
  });
`;

test("web-push loads with import(), with valid keys", () => {
  const keys = generateVapidKeys();
  const r = run(SEND, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey });
  assert.equal(r.configured, true);
  assert.match(r.outcome, /subscription must have 'auth' and 'p256dh' keys/, "the send reached web-push");
  assert.doesNotMatch(r.stderr, /\[Push\]/);
});

test("invalid VAPID keys: push is off, said once at start-up, and a send is refused before it reaches a push service", () => {
  const r = run(SEND, { VAPID_PUBLIC_KEY: "not-a-key", VAPID_PRIVATE_KEY: "not-a-key" });
  assert.equal(r.configured, false);
  assert.equal(r.outcome, "VAPID keys are not configured.");
  assert.match(r.stderr, /\[Push\] Invalid VAPID configuration/);
});

test("pdfkit loads with import(): the session plan and the Diwali PDFs are made", () => {
  const r = run(`
const diwali = require("./services/diwaliService");
const row = { participant: { lead_name: "A", partner_name: "B", gender: "Gents" }, bhajan_title: "T", scale: "5P" };
diwali.getFlatBhajanRows = async () => [row];
diwali.getFullSequences = async () => [{ id: 1, sequence_number: 1, session_period: "Morning", entries: [{ participantBhajan: row }] }];
const { generateSessionPlanPdf } = require("./services/sessionPdfService");
const { generateYearlyPdf, generateSequencePdf } = require("./services/diwaliExportService");
(async () => {
  const event = { id: 1, name: "Diwali" };
  const pdfs = [
    await generateSessionPlanPdf({ sessionDate: "2026-11-19", planItems: [{ stepNum: 1, singerName: "A", title: "T" }] }),
    await generateYearlyPdf(event),
    await generateSequencePdf(event)
  ];
  console.log(JSON.stringify({ heads: pdfs.map((b) => b.subarray(0, 5).toString("ascii")) }));
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`);
  assert.deepEqual(r.heads, ["%PDF-", "%PDF-", "%PDF-"]);
});
