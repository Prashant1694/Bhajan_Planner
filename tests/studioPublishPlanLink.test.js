// Publishing links each bhajan timestamp to the plan of its session date, whether the editor picked the
// bhajan (submission_id) or typed its title on a DAW marker. Found missing by the end-to-end studio test.
const test = require("node:test");
const assert = require("node:assert/strict");
const { setupTestDb } = require("./setup");

test("plan matcher: exact title, unique prefix, accents, and singer / plan order for repeats", () => {
  const r2 = require("../services/r2UploadService");
  const m = r2.createPlanMatcher([
    { id: 1, title: "Om Sai Ram", singer_name: "Asha" },
    { id: 2, title: "Govinda Hare Gopala", singer_name: "Ravi" },
    { id: 3, title: "Om Sai Ram", singer_name: "Meera" },
    { id: 4, title: "Shiva Shambho Shankara", singer_name: "Ravi" },
    { id: 5, title: "Jai Jagadīśa Hare", singer_name: "Asha" }
  ]);
  assert.equal(m.match("om  sai ram!", "Meera").id, 3, "the singer decides between two plans of the same bhajan");
  assert.equal(m.match("Om Sai Ram", "Samiti Singer").id, 1, "generic singer: first unused in plan order");
  assert.equal(m.match("Govinda Hare", "").id, 2, "typed start of a single planned title");
  assert.equal(m.match("jai jagadisa hare", "").id, 5, "accents do not block a match");
  assert.equal(m.match("Shiva", ""), null, "too short to guess");
  assert.equal(m.match("Closing Arati", ""), null, "not in the plan");

  const claimed = r2.createPlanMatcher([
    { id: 1, title: "Om Sai Ram", singer_name: "Asha" },
    { id: 3, title: "Om Sai Ram", singer_name: "Meera" }
  ]);
  claimed.claim(1);
  assert.equal(claimed.match("Om Sai Ram", "").id, 3, "a bhajan already picked by id is not reused");
});

test("publish: typed DAW markers link to that date's plan and take its singer and deity", async () => {
  await setupTestDb();
  const BhajanSubmission = require("../models/BhajanSubmission");
  const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
  const r2 = require("../services/r2UploadService");
  const date = "2026-12-03";
  const elsewhere = await BhajanSubmission.create({ session_date: "2026-12-10", singer_name: "Other", title: "Govinda Hare", deity: "Krishna" });
  const a = await BhajanSubmission.create({ session_date: date, singer_name: "Asha", title: "Om Sai Ram", deity: "Sai", list_order: 1 });
  const b = await BhajanSubmission.create({ session_date: date, singer_name: "Ravi", title: "Govinda Hare", deity: "Krishna", list_order: 2 });

  // The recording's address must be in the bucket's public address (audit P2.18).
  const savedPublicUrl = process.env.CLOUDFLARE_R2_PUBLIC_URL;
  process.env.CLOUDFLARE_R2_PUBLIC_URL = "https://pub.example";
  const res = await r2.publishSessionAudio(
    {
      session_date: date,
      storage_key: `recordings/${date}/s1/final-master.mp3`,
      audio_url: `https://pub.example/recordings/${date}/s1/final-master.mp3`,
      duration_seconds: 600,
      timestamps: [
        { bhajan_title: "om sai ram", singer_name: "Samiti Singer", start_seconds: 10 },
        // an id from another date's plan is not trusted for this date: relinked by title instead
        { bhajan_title: "Govinda Hare", singer_name: "Ravi", start_seconds: 300, submission_id: elsewhere.id },
        { bhajan_title: "Closing Arati", singer_name: "All", start_seconds: 550 }
      ]
    },
    {}
  ).finally(() => {
    if (savedPublicUrl === undefined) delete process.env.CLOUDFLARE_R2_PUBLIC_URL;
    else process.env.CLOUDFLARE_R2_PUBLIC_URL = savedPublicUrl;
  });
  assert.equal(res.timestampCount, 3);
  assert.equal(res.linkedTimestampCount, 2);
  const rows = await SessionAudioTimestamp.findAll({
    where: { session_audio_id: res.audio.id },
    order: [["order_index", "ASC"]],
    raw: true
  });
  assert.deepEqual(
    rows.map((r) => [r.submission_id, r.singer_name, r.deity, r.start_seconds, r.end_seconds]),
    [
      [a.id, "Asha", "Sai", 10, 300],
      [b.id, "Ravi", "Krishna", 300, 550],
      [null, "All", null, 550, 600]
    ]
  );
});
