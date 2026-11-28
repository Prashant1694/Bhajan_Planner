// Phase 8: the session journal (public/js/live-stream-session-journal.js) records a recording's way from
// Stop to published, so the recordings list can show it and an interrupted upload can be continued.
const test = require("node:test");
const assert = require("node:assert/strict");
const J = require("../public/js/live-stream-session-journal");

let t0 = Date.parse("2026-11-28T10:00:00Z");
const clock = () => (t0 += 1000);

function render(sha, bytes = 1000, gate = { pass: true, checks: [] }) {
  return { file: "final-master.flac", format: { id: "flac_24", label: "FLAC 24-bit" }, bytes, sha256: sha, durationSec: 60, gate };
}

test("a session goes from recorded to published, and the status line follows", () => {
  let j = J.create({ sessionDate: "2026-11-28", sessionUid: "s1" }, clock);
  assert.equal(J.status(j).stage, "recorded");
  j = J.recordStems(j, { ok: true, aligned: true, frameDiff: 0, bitExact: true, stems: [{ role: "ch1", name: "Ch1_Vocals_DRY.wav", frames: 10, pcmSha256: "a".repeat(64) }] }, clock);
  assert.deepEqual([J.status(j).stage, J.status(j).label], ["verified", "Stems verified (bit-exact)"]);
  j = J.recordConsole(j, { version: 2, ch1: { trimDb: 3 } }, clock);
  j = J.recordProject(j, { markerCount: 4 }, clock);
  assert.equal(J.status(j).stage, "editing");
  j = J.recordRender(j, render("f".repeat(64), 20e6), clock);
  assert.equal(J.status(j).stage, "rendered");
  j = J.startUpload(j, { key: "recordings/2026-11-28/s1/final-master.flac", uploadId: "u1", partSize: 8e6, totalParts: 3, file: "final-master.flac", fileBytes: 20e6, fileSha256: "f".repeat(64) }, clock);
  j = J.recordPart(j, 2, "\"e2\"", clock);
  j = J.recordPart(j, 1, "\"e1\"", clock);
  j = J.recordPart(j, 2, "\"e2b\"", clock); // a retried part replaces the earlier answer
  assert.deepEqual(j.upload.parts, [{ n: 1, etag: "\"e1\"" }, { n: 2, etag: "\"e2b\"" }]);
  assert.equal(J.status(j).label, "Upload stopped at 2 of 3 parts");
  j = J.completeUpload(j, { url: "https://pub.example/x.flac" }, clock);
  assert.equal(J.status(j).stage, "uploaded");
  j = J.recordPublish(j, { key: j.upload.key, url: j.upload.url, audioId: 7, title: "Thursday bhajans", timestampCount: 4, linkedCount: 4 }, clock);
  assert.deepEqual([J.status(j).stage, J.status(j).label], ["published", "Published: Thursday bhajans"]);
  assert.equal(j.publish.sha256, "f".repeat(64), "the published file's checksum comes from the render");
  // A new render after publishing: the session says it has changed.
  j = J.recordRender(j, render("9".repeat(64)), clock);
  assert.equal(J.status(j).stage, "changed");
  assert.ok(j.history.map((h) => h.event).join(",").startsWith("stems-verified,console-saved,project-saved,rendered,upload-started"));
});

test("an upload can be continued only for the same file", () => {
  let j = J.create({ sessionDate: "2026-11-28", sessionUid: "s2" }, clock);
  j = J.recordRender(j, render("a".repeat(64), 5e7), clock);
  j = J.startUpload(j, { key: "k", uploadId: "u9", partSize: 8e6, totalParts: 7, file: "final-master.flac", fileBytes: 5e7, fileSha256: "a".repeat(64) }, clock);
  j = J.recordPart(j, 1, "e", clock);
  const same = { name: "final-master.flac", bytes: 5e7, sha256: "a".repeat(64) };
  assert.equal(J.resumableUpload(j, same).uploadId, "u9");
  assert.equal(J.resumableUpload(j, Object.assign({}, same, { bytes: 5e7 + 1 })), null);
  assert.equal(J.resumableUpload(j, Object.assign({}, same, { sha256: "b".repeat(64) })), null);
  assert.equal(J.resumableUpload(j, Object.assign({}, same, { sha256: null })).uploadId, "u9", "checksum not yet known");
  // Rendering a different file abandons the unfinished upload so it can be cancelled on R2.
  const next = J.recordRender(j, render("c".repeat(64), 4e7), clock);
  assert.equal(next.upload, null);
  assert.deepEqual(next.abandonedUploads, [{ key: "k", uploadId: "u9" }]);
  assert.deepEqual(J.clearAbandoned(next, "u9", clock).abandonedUploads, []);
  // Re-rendering the identical file keeps the upload going.
  assert.equal(J.recordRender(j, render("a".repeat(64), 5e7), clock).upload.uploadId, "u9");
  // Cancelling an upload also queues it for cleanup.
  assert.deepEqual(J.dropUpload(j, "new key", clock).abandonedUploads, [{ key: "k", uploadId: "u9" }]);
});

test("reading a journal back: round trip, damaged sections, newer versions", () => {
  let j = J.create({ sessionDate: "2026-11-28", sessionUid: "s3" }, clock);
  j = J.recordRender(j, render("d".repeat(64)), clock);
  j = J.startUpload(j, { key: "k", uploadId: "u1", partSize: 8e6, totalParts: 2, file: "f", fileBytes: 1e7 }, clock);
  j = J.recordPart(j, 1, "e1", clock);
  const back = J.parse(J.serialize(j));
  assert.deepEqual(back.journal, j);
  assert.deepEqual(back.problems, []);

  const doc = JSON.parse(J.serialize(j));
  doc.render = { file: 42 };
  doc.upload.parts.push({ n: "x", etag: 5 }, { n: 0, etag: "z" });
  doc.extra = "dropped";
  const damaged = J.parse(doc);
  assert.equal(damaged.journal.render, null);
  assert.equal(damaged.journal.extra, undefined);
  assert.deepEqual(damaged.journal.upload.parts, [{ n: 1, etag: "e1" }]);
  assert.match(damaged.problems[0], /render/);

  assert.throws(() => J.parse("{"), /not valid JSON/);
  assert.throws(() => J.parse({ kind: "other" }), /not a session journal/);
  assert.throws(() => J.parse(Object.assign({}, doc, { schema: 99 })), /newer version/);
});

test("the gate result and failed stem checks show in the status", () => {
  let j = J.create({ sessionDate: "2026-11-28", sessionUid: "s4" }, clock);
  j = J.recordStems(j, { ok: false, stems: [], problems: ["CH2 is 480 frames shorter than CH1."] }, clock);
  assert.deepEqual([J.status(j).stage, J.status(j).next], ["problem", "CH2 is 480 frames shorter than CH1."]);
  j = J.recordRender(j, render("e".repeat(64)), clock);
  j = J.recordGate(j, { pass: false, checks: [{ id: "truePeak", status: "fail" }] }, clock);
  assert.equal(J.status(j).stage, "gate-failed");
});

test("the store writes changes in order, merges upload progress, and survives write errors", async () => {
  const written = [];
  let failNext = false;
  const errors = [];
  const store = J.createStore({
    read: async () => null,
    write: async (text) => {
      await new Promise((r) => setTimeout(r, 2));
      if (failNext) {
        failNext = false;
        throw new Error("disk unplugged");
      }
      written.push(JSON.parse(text));
      return true;
    }
  }, {
    clock,
    onError: (e) => errors.push(e.message)
  });
  const loaded = await store.load({ sessionDate: "2026-11-28", sessionUid: "s5" });
  assert.equal(loaded.existed, false);
  await store.update((j, c) => J.recordRender(j, render("a".repeat(64), 3e7), c));
  await store.update((j, c) => J.startUpload(j, { key: "k", uploadId: "u", partSize: 8e6, totalParts: 4, file: "final-master.flac", fileBytes: 3e7 }, c));
  for (let n = 1; n <= 3; n++) await store.update((j, c) => J.recordPart(j, n, `e${n}`, c), { lazy: true });
  await store.flush();
  // The first finished part is written at once; the two that finished while it was written go together.
  assert.equal(written.length, 4);
  assert.deepEqual(written.slice(2).map((w) => w.upload.parts.length), [1, 3]);
  failNext = true;
  await store.update((j, c) => J.recordPart(j, 4, "e4", c));
  assert.deepEqual(errors, ["disk unplugged"]);
  assert.equal(store.current().upload.parts.length, 4, "the state in memory is kept");
  await store.update((j, c) => J.completeUpload(j, { url: "u" }, c));
  assert.equal(written[written.length - 1].upload.parts.length, 4, "the next write carries it");

  const reread = J.createStore({ read: async () => J.serialize(written[written.length - 1]), write: async () => true }, { clock });
  const again = await reread.load({});
  assert.equal(again.existed, true);
  assert.equal(J.status(again.journal).stage, "uploaded");
});
