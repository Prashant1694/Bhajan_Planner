// The session journal (public/js/live-stream-session-journal.js) records a recording's way from Stop to
// published, so the recordings list can show it and an interrupted upload of the final MP3 can be continued.
const test = require("node:test");
const assert = require("node:assert/strict");
const J = require("../public/js/live-stream-session-journal");

let t0 = Date.parse("2026-11-28T10:00:00Z");
const clock = () => (t0 += 1000);

test("a session goes from recorded to published, and the status line follows", () => {
  let j = J.create({ sessionDate: "2026-11-28", sessionUid: "s1" }, clock);
  assert.deepEqual(J.status(j), { stage: "recorded", label: "Recorded", next: "Edit the stems in your DAW, then publish the final MP3 in Publish." });
  j = J.recordStems(j, { ok: true, aligned: true, frameDiff: 0, bitExact: true, stems: [{ role: "ch1", name: "Ch1_Vocals_DRY.wav", frames: 10, pcmSha256: "a".repeat(64) }] }, clock);
  assert.deepEqual([J.status(j).stage, J.status(j).label], ["verified", "Stems verified (bit-exact)"]);
  j = J.recordConsole(j, { version: 2, ch1: { trimDb: 3 } }, clock);
  j = J.startUpload(j, { key: "recordings/2026-11-28/session-2026-11-28/final-master-ffff.mp3", uploadId: "u1", partSize: 8e6, totalParts: 3, file: "Thursday final.mp3", fileBytes: 20e6, fileSha256: "f".repeat(64) }, clock);
  j = J.recordPart(j, 2, "\"e2\"", clock);
  j = J.recordPart(j, 1, "\"e1\"", clock);
  j = J.recordPart(j, 2, "\"e2b\"", clock); // a retried part replaces the earlier answer
  assert.deepEqual(j.upload.parts, [{ n: 1, etag: "\"e1\"" }, { n: 2, etag: "\"e2b\"" }]);
  assert.equal(J.status(j).label, "Upload stopped at 2 of 3 parts");
  j = J.completeUpload(j, { url: "https://pub.example/x.mp3" }, clock);
  assert.equal(J.status(j).stage, "uploaded");
  j = J.recordPublish(j, { key: j.upload.key, url: j.upload.url, audioId: 7, title: "Thursday bhajans", timestampCount: 4, linkedCount: 4, sha256: "f".repeat(64), file: "Thursday final.mp3" }, clock);
  assert.deepEqual([J.status(j).stage, J.status(j).label], ["published", "Published: Thursday bhajans"]);
  assert.equal(j.publish.sha256, "f".repeat(64));
  assert.deepEqual(j.history.map((h) => h.event), ["stems-verified", "console-saved", "upload-started", "uploaded", "published"]);
});

test("an upload can be continued only for the same file", () => {
  let j = J.create({ sessionDate: "2026-11-28", sessionUid: "s2" }, clock);
  j = J.startUpload(j, { key: "k", uploadId: "u9", partSize: 8e6, totalParts: 7, file: "final.mp3", fileBytes: 5e7, fileSha256: "a".repeat(64) }, clock);
  j = J.recordPart(j, 1, "e", clock);
  const same = { name: "final.mp3", bytes: 5e7, sha256: "a".repeat(64) };
  assert.equal(J.resumableUpload(j, same).uploadId, "u9");
  assert.equal(J.resumableUpload(j, Object.assign({}, same, { bytes: 5e7 + 1 })), null);
  assert.equal(J.resumableUpload(j, Object.assign({}, same, { sha256: "b".repeat(64) })), null);
  assert.equal(J.resumableUpload(j, Object.assign({}, same, { sha256: null })).uploadId, "u9", "checksum not yet known");
  // Cancelling an upload queues it for cleanup on R2.
  const dropped = J.dropUpload(j, "new key", clock);
  assert.equal(dropped.upload, null);
  assert.deepEqual(dropped.abandonedUploads, [{ key: "k", uploadId: "u9" }]);
  assert.deepEqual(J.clearAbandoned(dropped, "u9", clock).abandonedUploads, []);
});

test("reading a journal back: round trip, damaged sections, a former DAW's sections, newer versions", () => {
  let j = J.create({ sessionDate: "2026-11-28", sessionUid: "s3" }, clock);
  j = J.startUpload(j, { key: "k", uploadId: "u1", partSize: 8e6, totalParts: 2, file: "f", fileBytes: 1e7 }, clock);
  j = J.recordPart(j, 1, "e1", clock);
  const back = J.parse(J.serialize(j));
  assert.deepEqual(back.journal, j);
  assert.deepEqual(back.problems, []);

  const doc = JSON.parse(J.serialize(j));
  doc.upload.parts.push({ n: "x", etag: 5 }, { n: 0, etag: "z" });
  doc.extra = "dropped";
  doc.stems = { ok: "yes" };
  const damaged = J.parse(doc);
  assert.equal(damaged.journal.stems, null);
  assert.equal(damaged.journal.extra, undefined);
  assert.deepEqual(damaged.journal.upload.parts, [{ n: 1, etag: "e1" }]);
  assert.match(damaged.problems[0], /stems/);

  // A journal the studio's former DAW wrote (a render, a project) still reads, and its publish still shows.
  const old = JSON.parse(J.serialize(j));
  old.render = { file: "final-master.flac", format: { id: "flac_24" }, bytes: 10, sha256: "d".repeat(64) };
  old.project = { file: "daw-project.json" };
  const oldBack = J.parse(old);
  assert.deepEqual(oldBack.problems, []);
  const published = J.recordPublish(oldBack.journal, { key: "k", url: "u", title: "Old" }, clock);
  assert.equal(published.publish.sha256, "d".repeat(64));
  assert.equal(J.status(published).stage, "published");

  assert.throws(() => J.parse("{"), /not valid JSON/);
  assert.throws(() => J.parse({ kind: "other" }), /not a session journal/);
  assert.throws(() => J.parse(Object.assign({}, doc, { schema: 99 })), /newer version/);
});

test("failed stem checks show in the status", () => {
  let j = J.create({ sessionDate: "2026-11-28", sessionUid: "s4" }, clock);
  j = J.recordStems(j, { ok: false, stems: [], problems: ["CH2 is 480 frames shorter than CH1."] }, clock);
  assert.deepEqual([J.status(j).stage, J.status(j).next], ["problem", "CH2 is 480 frames shorter than CH1."]);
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
  await store.update((j, c) => J.recordConsole(j, { version: 2 }, c));
  await store.update((j, c) => J.startUpload(j, { key: "k", uploadId: "u", partSize: 8e6, totalParts: 4, file: "final.mp3", fileBytes: 3e7 }, c));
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
