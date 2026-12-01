// Diwali data safety (audit P1.13, and the Diwali parts of P1.15): every change names its
// Diwali year (a tab showing 2025 can no longer change 2026), finalized sequences are read-only
// until unfinalized, regenerating refuses while one is finalized and keeps each draft
// sequence's date, session time and musicians, editing a pair keeps its shruti, and the Excel
// import gives ladies' pairs the ladies' pitch.
const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const ExcelJS = require("exceljs");
const { Op } = require("sequelize");
const { setupTestDb } = require("./setup");

let app;
let models;
let diwaliService;
let importService;
let ev2025;
let ev2026;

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

function postJson(auth, url, body = {}) {
  return auth.agent
    .post(url)
    .set("X-CSRF-Token", auth.csrf)
    .set("Accept", "application/json")
    .send(body);
}

async function sequencesOf(event) {
  return models.DiwaliSequence.findAll({
    where: { event_id: event.id, sequence_type: "Auto" },
    include: [{ model: models.DiwaliSequenceEntry, as: "entries" }],
    order: [["sequence_number", "ASC"]]
  });
}

function entryIds(sequence) {
  return [...sequence.entries].sort((a, b) => a.sequence_order - b.sequence_order).map((e) => e.id);
}

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
  models = require("../models/diwaliModels");
  diwaliService = require("../services/diwaliService");
  importService = require("../services/diwaliImportService");
  ev2025 = await models.DiwaliEvent.create({ year: 2025, name: "Diwali 2025", status: "Archived" });
  ev2026 = await models.DiwaliEvent.create({ year: 2026, name: "Diwali 2026", status: "Active" });
  for (const event of [ev2025, ev2026]) {
    for (let p = 1; p <= 4; p++) {
      await diwaliService.createParticipantWithBhajans({
        event_id: event.id,
        lead_name: `Lead ${event.year}-${p}`,
        partner_name: `Partner ${event.year}-${p}`,
        gender: p % 2 ? "Gents" : "Ladies",
        bhajans: [
          { bhajan_title: `Bhajan ${event.year}-${p}-A`, scale: "C", shruti: "5P" },
          { bhajan_title: `Bhajan ${event.year}-${p}-B`, scale: "D" }
        ]
      });
    }
  }
});

test("a change applies to the year the page sent, never to the year another tab opened", async () => {
  const auth = await login();
  await auth.agent.get("/admin/diwali?year=2026"); // another tab: the session now says 2026

  const res = await postJson(auth, `/admin/diwali/sequence/generate?eventId=${ev2025.id}`, {
    numSequences: 2
  });
  assert.equal(res.status, 200, res.text);
  assert.equal((await sequencesOf(ev2025)).length, 2);
  assert.equal((await sequencesOf(ev2026)).length, 0, "2026 was not touched");

  const noYear = await postJson(auth, "/admin/diwali/sequence/generate", { numSequences: 3 });
  assert.equal(noYear.status, 400);
  assert.match(noYear.body.error, /did not say which Diwali year/);
  assert.equal((await sequencesOf(ev2026)).length, 0);
  assert.equal((await sequencesOf(ev2025)).length, 2);

  // An entry form naming a year that does not exist is not saved into another year.
  const before = await models.DiwaliParticipant.count();
  const entryPage = await auth.agent.get("/admin/diwali/entry?year=2026");
  await auth.agent.post("/admin/diwali/entry").type("form").send({
    _csrf: extractCsrf(entryPage.text),
    year: "1999",
    lead_name: "Wrong Year Lead",
    partner_name: "Wrong Year Partner",
    gender: "Gents",
    bhajan_title: "Wrong Year Bhajan"
  });
  assert.equal(await models.DiwaliParticipant.count(), before);
});

test("a finalized sequence cannot be changed until it is unfinalized", async () => {
  const auth = await login();
  const q = `?eventId=${ev2025.id}`;
  let [seq1, seq2] = await sequencesOf(ev2025);
  const musicians = await postJson(auth, `/admin/diwali/sequence/assign-musicians${q}`, {
    sequenceId: seq1.id,
    harmoniumPlayer: "Harmonium One",
    tablaPlayer: "Tabla One"
  });
  assert.equal(musicians.status, 200, musicians.text);
  assert.equal((await postJson(auth, `/admin/diwali/sequence/finalize/${seq1.id}${q}`)).status, 200);

  // The pages say which year they show and that sequence 1 is finalized.
  const editor = await auth.agent.get("/admin/diwali/sequence/editor?year=2025");
  assert.equal(editor.status, 200);
  assert.ok(editor.text.includes(`data-diwali-event-id="${ev2025.id}"`));
  assert.match(editor.text, /data-finalized-auto="1"/);
  assert.ok(editor.text.includes(`data-diwali-seq-action="unfinalize" data-id="${seq1.id}" data-number="1"`), "Unfinalize on sequence 1");
  assert.ok(!editor.text.includes(`data-diwali-action="delete-sequence" data-id="${seq1.id}"`), "no Delete button on a finalized sequence");
  const dashboard = await auth.agent.get("/admin/diwali?year=2025");
  assert.equal(dashboard.status, 200);
  assert.ok(dashboard.text.includes(`name="eventId" value="${ev2025.id}"`));

  const order = entryIds(seq1);
  const attempts = [
    ["/admin/diwali/sequence/save-order", { sequenceId: seq1.id, orderedEntryIds: [...order].reverse() }],
    ["/admin/diwali/sequence/assign-date", { sequenceId: seq1.id, assignedDate: "2025-10-20" }],
    ["/admin/diwali/sequence/assign-period", { sequenceId: seq1.id, sessionPeriod: "Evening" }],
    [
      "/admin/diwali/sequence/assign-musicians",
      { sequenceId: seq1.id, harmoniumPlayer: "Someone Else", tablaPlayer: "Someone Else" }
    ],
    ["/admin/diwali/sequence/move-entry", { entryId: entryIds(seq2)[0], targetSequenceId: seq1.id }],
    ["/admin/diwali/sequence/move-entry", { entryId: order[0], targetSequenceId: seq2.id }],
    [`/admin/diwali/sequence/delete/${seq1.id}`, {}]
  ];
  for (const [url, body] of attempts) {
    const res = await postJson(auth, `${url}${q}`, body);
    assert.equal(res.status, 400, `${url} must be refused`);
    assert.match(res.body.error, /finalized/);
  }

  // Removing one of its bhajans from the event is refused too.
  const firstEntry = await models.DiwaliSequenceEntry.findByPk(order[0]);
  const removeBhajan = await postJson(
    auth,
    `/admin/diwali/bhajan/delete/${firstEntry.participant_bhajan_id}${q}`
  );
  assert.equal(removeBhajan.status, 400);
  assert.match(removeBhajan.body.error, /finalized/);

  // Edit Pair / Assign Bhajans cannot change what the finalized sequence shows either.
  const lockedBhajan = await models.DiwaliParticipantBhajan.findByPk(firstEntry.participant_bhajan_id);
  const pair = await models.DiwaliParticipant.findByPk(lockedBhajan.participant_id, {
    include: [{ model: models.DiwaliParticipantBhajan, as: "bhajans" }]
  });
  const otherPair = await models.DiwaliParticipant.findOne({ where: { event_id: ev2025.id, id: { [Op.ne]: pair.id } } });
  const asSent = (b, patch = {}) => Object.assign({
    id: b.id,
    bhajan_title: b.bhajan_title,
    participant_id: b.participant_id,
    master_bhajan_id: b.master_bhajan_id,
    scale: b.scale,
    tabla: b.tabla,
    shruti: b.shruti,
    deity: b.deity,
    remarks: b.remarks
  }, patch);
  const editPair = (bhajans, names = {}) => postJson(auth, `/admin/diwali/participant/update/${pair.id}${q}`, Object.assign({
    lead_name: pair.lead_name,
    partner_name: pair.partner_name,
    gender: pair.gender,
    remarks: pair.remarks || "",
    bhajans
  }, names));
  const others = pair.bhajans.filter((b) => b.id !== lockedBhajan.id).map((b) => asSent(b));
  for (const [what, patch, names] of [
    ["a new title", { bhajan_title: "CHANGED AFTER FINALIZE" }, {}],
    ["a new pitch", { scale: "G#" }, {}],
    ["another pair", { participant_id: otherPair.id }, {}],
    ["new singer names", {}, { lead_name: "Renamed Lead" }]
  ]) {
    const res = await editPair([asSent(lockedBhajan, patch), ...others], names);
    assert.equal(res.status, 400, `${what} must be refused`);
    assert.match(res.body.error, /finalized/);
  }
  const still = await models.DiwaliParticipantBhajan.findByPk(lockedBhajan.id);
  assert.equal(still.bhajan_title, lockedBhajan.bhajan_title);
  assert.equal(still.scale, lockedBhajan.scale);
  assert.equal(Number(still.participant_id), Number(lockedBhajan.participant_id));
  assert.equal((await models.DiwaliParticipant.findByPk(pair.id)).lead_name, pair.lead_name);
  // Sent back unchanged, the pair can still get a new bhajan.
  const added = await editPair([asSent(lockedBhajan), ...others, { bhajan_title: "A New Bhajan", scale: "E" }]);
  assert.equal(added.status, 200, added.text);

  // And so is regenerating.
  const regenerate = await postJson(auth, `/admin/diwali/sequence/generate${q}`, { numSequences: 2 });
  assert.equal(regenerate.status, 400);
  assert.match(regenerate.body.error, /finalized, so nothing was regenerated/);

  [seq1, seq2] = await sequencesOf(ev2025);
  assert.equal(seq1.status, "Finalized");
  assert.deepEqual(entryIds(seq1), order);
  assert.equal(seq1.assigned_date, null);
  assert.equal(seq1.harmonium_player, "Harmonium One");

  const unfinalize = await postJson(auth, `/admin/diwali/sequence/unfinalize/${seq1.id}${q}`);
  assert.equal(unfinalize.status, 200);
  const dated = await postJson(auth, `/admin/diwali/sequence/assign-date${q}`, {
    sequenceId: seq1.id,
    assignedDate: "2025-10-20"
  });
  assert.equal(dated.status, 200, dated.text);
});

test("regenerating keeps each sequence number's date, session time and musicians", async () => {
  const auth = await login();
  const q = `?eventId=${ev2025.id}`;
  const [, seq2] = await sequencesOf(ev2025);
  await postJson(auth, `/admin/diwali/sequence/assign-date${q}`, { sequenceId: seq2.id, assignedDate: "2025-10-21" });
  await postJson(auth, `/admin/diwali/sequence/assign-period${q}`, { sequenceId: seq2.id, sessionPeriod: "Evening" });
  await postJson(auth, `/admin/diwali/sequence/assign-musicians${q}`, {
    sequenceId: seq2.id,
    harmoniumPlayer: "Harmonium Two",
    tablaPlayer: "Tabla Two"
  });

  const res = await postJson(auth, `/admin/diwali/sequence/generate${q}`, { numSequences: 2 });
  assert.equal(res.status, 200, res.text);
  const [newSeq1, newSeq2] = await sequencesOf(ev2025);
  assert.notEqual(newSeq2.id, seq2.id, "the sequences were rebuilt");
  assert.equal(newSeq1.assigned_date, "2025-10-20");
  assert.equal(newSeq2.assigned_date, "2025-10-21");
  assert.equal(newSeq2.session_period, "Evening");
  assert.equal(newSeq2.harmonium_player, "Harmonium Two");
  assert.equal(newSeq2.tabla_player, "Tabla Two");
  assert.equal(newSeq2.status, "Draft");
});

test("editing a pair keeps the shruti that the edit form does not show", async () => {
  const auth = await login();
  const participant = await models.DiwaliParticipant.findOne({
    where: { event_id: ev2026.id, lead_name: "Lead 2026-1" },
    include: [{ model: models.DiwaliParticipantBhajan, as: "bhajans" }]
  });
  const bhajanA = participant.bhajans.find((b) => b.bhajan_title.endsWith("-A"));
  const bhajanB = participant.bhajans.find((b) => b.bhajan_title.endsWith("-B"));
  assert.equal(bhajanA.shruti, "5P");

  const asSentByOldForm = (b, scale) => ({
    id: b.id,
    bhajan_title: b.bhajan_title,
    participant_id: participant.id,
    master_bhajan_id: null,
    scale,
    tabla: "",
    deity: "",
    remarks: ""
  });
  const res = await postJson(auth, `/admin/diwali/participant/update/${participant.id}?eventId=${ev2026.id}`, {
    lead_name: participant.lead_name,
    partner_name: participant.partner_name,
    gender: participant.gender,
    remarks: "",
    bhajans: [asSentByOldForm(bhajanA, "C#"), { ...asSentByOldForm(bhajanB, "D"), shruti: "2P" }]
  });
  assert.equal(res.status, 200, res.text);
  const savedA = await models.DiwaliParticipantBhajan.findByPk(bhajanA.id);
  const savedB = await models.DiwaliParticipantBhajan.findByPk(bhajanB.id);
  assert.equal(savedA.shruti, "5P", "not sent: kept");
  assert.equal(savedA.scale, "C#");
  assert.equal(savedB.shruti, "2P", "sent: saved");
});

test("the Excel import gives ladies' pairs the ladies' pitch from the Master Bank", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const { femaleFallbackShruti } = require("../services/diwaliScale");
  await MasterBhajan.create({
    title: "Diwali Pitch Probe Bhajan",
    deity: "Sai",
    shruti: "5P",
    shruti_female: "1.5P",
    origin: "admin"
  });
  await MasterBhajan.create({ title: "Diwali Pitch Fallback Bhajan", deity: "Sai", shruti: "6P", origin: "admin" });

  const workbook = new ExcelJS.Workbook();
  const ladies = workbook.addWorksheet("Ladies");
  ladies.addRow(["Lead", "Partner", "Bhajan"]);
  ladies.addRow(["Lady Lead", "Lady Partner", "Diwali Pitch Probe Bhajan"]);
  ladies.addRow(["Lady Lead", "Lady Partner", "Diwali Pitch Fallback Bhajan"]);
  const gents = workbook.addWorksheet("Gents");
  gents.addRow(["Lead", "Partner", "Bhajan"]);
  gents.addRow(["Gent Lead", "Gent Partner", "Diwali Pitch Probe Bhajan"]);

  const preview = await importService.parseExcelBuffer(Buffer.from(await workbook.xlsx.writeBuffer()));
  const scaleOf = (gender, title) =>
    preview.participants
      .find((p) => p.gender === gender)
      .bhajans.find((b) => b.bhajan_title === title).scale;
  assert.equal(scaleOf("Ladies", "Diwali Pitch Probe Bhajan"), "1.5P");
  assert.equal(scaleOf("Ladies", "Diwali Pitch Fallback Bhajan"), femaleFallbackShruti("6P"));
  assert.notEqual(femaleFallbackShruti("6P"), "6P");
  assert.equal(scaleOf("Gents", "Diwali Pitch Probe Bhajan"), "5P");
});
