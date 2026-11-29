// Smaller data-loss bugs (audit P1.15, server part): renaming a singer carries their history
// along, deleting a singer with songbook entries works, and saving recording timestamps is one
// step that keeps every timestamp even when one points at a bhajan that no longer exists.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { setupTestDb } = require("./setup");

let app;
let Singer;
let SingerBookmark;
let BhajanSubmission;
let SessionAudio;
let SessionAudioTimestamp;
let MasterBhajan;

function extractCsrf(html) {
  const meta = html.match(/name="csrf-token"\s+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = html.match(/name="_csrf"\s+value="([^"]+)"/i);
  return input ? input[1] : "";
}

async function login() {
  const agent = request.agent(app);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({
    username: process.env.SUPER_ADMIN_USER,
    password: process.env.SUPER_ADMIN_PASS,
    _csrf: extractCsrf(page.text)
  });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: extractCsrf(dash.text) };
}

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
  Singer = require("../models/Singer");
  SingerBookmark = require("../models/SingerBookmark");
  BhajanSubmission = require("../models/BhajanSubmission");
  SessionAudio = require("../models/SessionAudio");
  SessionAudioTimestamp = require("../models/SessionAudioTimestamp");
  MasterBhajan = require("../models/MasterBhajan");
});

test("renaming a singer renames them in their bhajans and recordings too", async () => {
  const singer = await Singer.create({ name: "Rename Probe", gender: "Male" });
  const [asLead, variant, asPartner, other] = await BhajanSubmission.bulkCreate([
    { session_date: "2025-05-01", singer_name: "Rename Probe", title: "Probe Bhajan One", deity: "Sai" },
    { session_date: "2025-05-08", singer_name: " rename probe ", title: "Probe Bhajan Two", deity: "Sai" },
    {
      session_date: "2025-05-15",
      singer_name: "Someone Else",
      partner_name: "Rename Probe",
      title: "Probe Bhajan Three",
      deity: "Sai"
    },
    { session_date: "2025-05-15", singer_name: "Someone Else", title: "Probe Bhajan Four", deity: "Sai" }
  ]);
  const audio = await SessionAudio.create({ session_date: "2025-05-01", audio_url: "https://example.test/1.mp3" });
  const stamp = await SessionAudioTimestamp.create({
    session_audio_id: audio.id,
    submission_id: asLead.id,
    bhajan_title: "Probe Bhajan One",
    singer_name: "Rename Probe",
    start_seconds: 10
  });

  const auth = await login();
  const res = await auth.agent
    .post(`/api/admin/edit-singer/${singer.id}`)
    .type("form")
    .send({ _csrf: auth.csrf, name: "Rename Probe Corrected", gender: "Male" });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, "/admin/singers");

  assert.equal((await Singer.findByPk(singer.id)).name, "Rename Probe Corrected");
  assert.equal((await BhajanSubmission.findByPk(asLead.id)).singer_name, "Rename Probe Corrected");
  assert.equal((await BhajanSubmission.findByPk(variant.id)).singer_name, "Rename Probe Corrected");
  assert.equal((await BhajanSubmission.findByPk(asPartner.id)).partner_name, "Rename Probe Corrected");
  assert.equal((await BhajanSubmission.findByPk(asPartner.id)).singer_name, "Someone Else");
  assert.equal((await BhajanSubmission.findByPk(other.id)).singer_name, "Someone Else");
  assert.equal((await SessionAudioTimestamp.findByPk(stamp.id)).singer_name, "Rename Probe Corrected");

  // Renaming onto another singer's name is refused, and nothing changes.
  await Singer.create({ name: "Clash Target", gender: "Female" });
  const clash = await auth.agent
    .post(`/api/admin/edit-singer/${singer.id}`)
    .type("form")
    .send({ _csrf: auth.csrf, name: "clash target", gender: "Male" });
  assert.equal(clash.status, 302);
  assert.match(decodeURIComponent(clash.headers.location), /already in the Singers Directory/);
  assert.equal((await Singer.findByPk(singer.id)).name, "Rename Probe Corrected");
  assert.equal((await BhajanSubmission.findByPk(asLead.id)).singer_name, "Rename Probe Corrected");
});

test("a singer with songbook entries can be deleted; their sung bhajans stay", async () => {
  const singer = await Singer.create({ name: "Delete Probe", gender: "Female" });
  const master = await MasterBhajan.findOne({ where: { is_active: true } });
  await SingerBookmark.create({ singer_id: singer.id, master_id: master.id, custom_scale: "2P" });
  const sung = await BhajanSubmission.create({
    session_date: "2025-06-05",
    singer_name: "Delete Probe",
    title: master.title,
    deity: "Sai"
  });

  const auth = await login();
  const res = await auth.agent
    .post(`/api/admin/delete-singer/${singer.id}`)
    .type("form")
    .send({ _csrf: auth.csrf });
  assert.equal(res.status, 302, "the foreign key used to turn this into an error page");
  assert.equal(await Singer.findByPk(singer.id), null);
  assert.equal(await SingerBookmark.count({ where: { singer_id: singer.id } }), 0);
  assert.ok(await BhajanSubmission.findByPk(sung.id));
});

test("saving timestamps keeps them all when one points at a bhajan that no longer exists", async () => {
  const date = "2025-07-03";
  const [first, second, gone] = await BhajanSubmission.bulkCreate([
    { session_date: date, singer_name: "Stamp Singer", title: "Stamp Bhajan One", deity: "Sai" },
    { session_date: date, singer_name: "Stamp Singer", title: "Stamp Bhajan Two", deity: "Sai" },
    { session_date: date, singer_name: "Stamp Singer", title: "Stamp Bhajan Three", deity: "Sai" }
  ]);
  const audio = await SessionAudio.create({ session_date: date, audio_url: "https://example.test/2.mp3" });
  await SessionAudioTimestamp.bulkCreate([
    { session_audio_id: audio.id, submission_id: first.id, bhajan_title: "Stamp Bhajan One", singer_name: "Stamp Singer", start_seconds: 5 },
    { session_audio_id: audio.id, submission_id: second.id, bhajan_title: "Stamp Bhajan Two", singer_name: "Stamp Singer", start_seconds: 300 }
  ]);
  const staleId = gone.id;
  await gone.destroy(); // e.g. removed from the plan while the editor was open

  const auth = await login();
  const res = await auth.agent
    .post(`/admin/api/sessions/${date}/audio/timestamps`)
    .set("X-CSRF-Token", auth.csrf)
    .set("Accept", "application/json")
    .send({
      timestamps: [
        { submission_id: first.id, bhajan_title: "Stamp Bhajan One", singer_name: "Stamp Singer", start_timestamp: "00:05" },
        { submission_id: second.id, bhajan_title: "Stamp Bhajan Two", singer_name: "Stamp Singer", start_timestamp: "05:00" },
        { submission_id: staleId, bhajan_title: "Stamp Bhajan Three", singer_name: "Stamp Singer", start_timestamp: "10:00" }
      ]
    });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.count, 3);
  assert.equal(res.body.unlinked, 1);

  const saved = await SessionAudioTimestamp.findAll({
    where: { session_audio_id: audio.id },
    order: [["start_seconds", "ASC"]],
    raw: true
  });
  assert.deepEqual(
    saved.map((t) => [t.bhajan_title, t.submission_id]),
    [
      ["Stamp Bhajan One", first.id],
      ["Stamp Bhajan Two", second.id],
      ["Stamp Bhajan Three", null]
    ]
  );
});

test("a save that fails while inserting keeps the old timestamps (they used to be deleted first)", async () => {
  const date = "2025-07-10";
  const [row] = await BhajanSubmission.bulkCreate([
    { session_date: date, singer_name: "Stamp Singer", title: "Stamp Bhajan Kept", deity: "Sai" }
  ]);
  const audio = await SessionAudio.create({ session_date: date, audio_url: "https://example.test/3.mp3" });
  await SessionAudioTimestamp.create({
    session_audio_id: audio.id,
    submission_id: row.id,
    bhajan_title: "Stamp Bhajan Kept",
    singer_name: "Stamp Singer",
    start_seconds: 42
  });

  const auth = await login();
  const realBulkCreate = SessionAudioTimestamp.bulkCreate;
  SessionAudioTimestamp.bulkCreate = async () => {
    throw new Error("simulated write failure");
  };
  let res;
  try {
    res = await auth.agent
      .post(`/admin/api/sessions/${date}/audio/timestamps`)
      .set("X-CSRF-Token", auth.csrf)
      .set("Accept", "application/json")
      .send({ timestamps: [{ submission_id: row.id, bhajan_title: "Stamp Bhajan Kept", singer_name: "Stamp Singer", start_timestamp: "01:00" }] });
  } finally {
    SessionAudioTimestamp.bulkCreate = realBulkCreate;
  }
  assert.ok(res.status >= 400, `the failed save is reported (${res.status})`);
  const saved = await SessionAudioTimestamp.findAll({ where: { session_audio_id: audio.id }, raw: true });
  assert.deepEqual(saved.map((t) => [t.bhajan_title, t.start_seconds]), [["Stamp Bhajan Kept", 42]], "the old timestamp is still there");
});
