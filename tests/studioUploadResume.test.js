// Phase 8: the final master's upload survives a dropped connection. Parts go up four at a time; with the
// session journal a paused upload continues with the parts already on R2 (no new upload, nothing sent
// twice), an upload R2 forgot starts again, and a finished upload whose publish failed is only published.
/* global File, Response */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const J = require("../public/js/live-stream-session-journal");

function freshUploads() {
  const p = require.resolve("../public/js/live-stream-r2-upload");
  delete require.cache[p];
  return require(p);
}

const MB = 1024 * 1024;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// A fake server + R2: records every call; `failPart(n, attempt)` decides whether a part PUT fails.
function fakeCloud(opts = {}) {
  const calls = { init: 0, complete: [], publish: [], puts: [], abort: 0 };
  let inFlight = 0;
  let maxInFlight = 0;
  let uploads = 0;
  const attempts = new Map();
  const fetch = async (url, o = {}) => {
    const u = String(url);
    if (u.endsWith("/r2/upload-init")) {
      calls.init += 1;
      uploads += 1;
      return json({ success: true, uploadId: `up-${uploads}`, key: JSON.parse(o.body).key });
    }
    if (u.endsWith("/r2/presign")) {
      const b = JSON.parse(o.body);
      return json({ success: true, url: `https://r2.test/${b.uploadId || "single"}?part=${b.partNumber || 0}`, key: b.key, publicUrl: "https://cdn.test/final-master.flac" });
    }
    if (u.startsWith("https://r2.test/")) {
      const n = Number(u.split("part=")[1]);
      const up = u.slice("https://r2.test/".length).split("?")[0];
      const k = `${up}:${n}`;
      attempts.set(k, (attempts.get(k) || 0) + 1);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      if (opts.expired && opts.expired(up)) return new Response("", { status: 404 });
      if (opts.failPart && opts.failPart(n, attempts.get(k), up)) return new Response("", { status: 500 });
      calls.puts.push({ up, n, bytes: o.body.byteLength });
      return new Response("", { status: 200, headers: { ETag: `"${up}-${n}"` } });
    }
    if (u.endsWith("/r2/upload-complete")) {
      calls.complete.push(JSON.parse(o.body));
      return json({ success: true, publicUrl: "https://cdn.test/final-master.flac" });
    }
    if (u.endsWith("/r2/upload-abort")) {
      calls.abort += 1;
      return json({ success: true });
    }
    if (u.endsWith("/r2/publish")) {
      calls.publish.push(JSON.parse(o.body));
      if (opts.failPublish && opts.failPublish(calls.publish.length)) return json({ success: false, error: "database is locked" }, 500);
      return json({ success: true, audio: { id: 3, title: "t", session_date: "2026-11-28" }, timestampCount: 1 });
    }
    throw new Error(`unexpected ${u}`);
  };
  return { fetch, calls, maxInFlight: () => maxInFlight };
}

function masterFile(mb, seed = 7) {
  const bytes = new Uint8Array(Math.round(mb * MB));
  let x = seed;
  for (let i = 0; i < bytes.length; i += 1) {
    x = (x * 1103515245 + 12345) >>> 0;
    bytes[i] = x >>> 24;
  }
  return { file: new File([bytes], "final-master.flac", { type: "audio/flac" }), sha: crypto.createHash("sha256").update(bytes).digest("hex") };
}

async function journalStore() {
  const store = J.createStore({ read: async () => null, write: async () => true });
  await store.load({ sessionDate: "2026-11-28", sessionUid: "s1" });
  return store;
}

const base = { sessionDate: "2026-11-28", sessionUid: "s1", title: "t", durationSeconds: 60, timestamps: [{ bhajan_title: "A", start_seconds: 1 }], csrfToken: "x", retryBaseMs: 1 };

test("parts go up four at a time and the checksum is computed in pieces", async () => {
  const Up = freshUploads();
  const cloud = fakeCloud();
  const orig = globalThis.fetch;
  globalThis.fetch = cloud.fetch;
  const sliced = [];
  globalThis.LiveStreamContainers = {
    createSha256: () => {
      const h = crypto.createHash("sha256");
      return { update: (b) => { sliced.push(b.length); h.update(b); }, digestHex: () => h.digest("hex") };
    }
  };
  try {
    const { file, sha } = masterFile(41);
    const out = await Up.uploadFileToR2AndPublish(Object.assign({ file }, base));
    assert.equal(out.checksumSha256, sha);
    assert.equal(cloud.calls.publish[0].checksum_sha256, sha);
    assert.ok(Math.max(...sliced) <= 8 * MB, "read in 8 MB slices");
    assert.equal(cloud.calls.puts.length, 6);
    assert.equal(cloud.maxInFlight(), 4);
    assert.deepEqual(cloud.calls.complete[0].parts.map((p) => p.PartNumber), [1, 2, 3, 4, 5, 6]);
    assert.equal(cloud.calls.abort, 0);
  } finally {
    globalThis.fetch = orig;
    delete globalThis.LiveStreamContainers;
  }
});

test("a file the bridge can hash is not read by the page", async () => {
  const Up = freshUploads();
  const reads = [];
  const lazy = {
    name: "final-master.wav",
    size: 100,
    lazy: true,
    sha256: async () => ({ sha256: "ab".repeat(32), size: 100 }),
    slice: () => { reads.push(1); return { arrayBuffer: async () => new ArrayBuffer(0) }; }
  };
  assert.equal(await Up.computeFileSha256(lazy), "ab".repeat(32));
  assert.equal(reads.length, 0);
});

test("a paused upload continues with the parts already sent; a new render abandons it", async () => {
  const Up = freshUploads();
  const store = await journalStore();
  const { file, sha } = masterFile(41);
  await store.update((j, c) => J.recordRender(j, { file: file.name, format: { id: "flac_24" }, bytes: file.size, sha256: sha }, c));
  let broken = true;
  const cloud = fakeCloud({ failPart: (n) => broken && n === 4 });
  const orig = globalThis.fetch;
  globalThis.fetch = cloud.fetch;
  try {
    await assert.rejects(
      Up.uploadFileToR2AndPublish(Object.assign({ file, journal: J.uploadAdapter(store), stallLimitMs: 150 }, base)),
      /paused with 5 of 6 parts sent; press Upload again/
    );
    await store.flush();
    const paused = store.current();
    assert.equal(paused.upload.uploadId, "up-1");
    assert.deepEqual(paused.upload.parts.map((p) => p.n), [1, 2, 3, 5, 6]);
    assert.equal(J.status(paused).stage, "uploading");
    assert.equal(cloud.calls.abort, 0, "the unfinished upload stays open on R2");

    broken = false;
    const putsBefore = cloud.calls.puts.length;
    const out = await Up.uploadFileToR2AndPublish(Object.assign({ file, journal: J.uploadAdapter(store) }, base));
    assert.equal(out.success, true);
    assert.equal(cloud.calls.init, 1, "no second upload was started");
    assert.deepEqual(cloud.calls.puts.slice(putsBefore).map((p) => p.n), [4], "only the missing part was sent");
    assert.deepEqual(cloud.calls.complete[0].parts, [1, 2, 3, 4, 5, 6].map((n) => ({ PartNumber: n, ETag: `"up-1-${n}"` })));
    await store.flush();
    assert.equal(J.status(store.current()).stage, "uploaded");
    assert.equal(cloud.calls.publish.length, 1);
  } finally {
    globalThis.fetch = orig;
  }
});

test("an upload R2 no longer has starts once more; a finished upload whose publish failed is only published", async () => {
  const Up = freshUploads();
  const store = await journalStore();
  const { file, sha } = masterFile(17);
  await store.update((j, c) => J.startUpload(j, { key: "recordings/2026-11-28/s1/final-master.flac", uploadId: "gone", partSize: 8 * MB, totalParts: 3, file: file.name, fileBytes: file.size, fileSha256: sha }, c));
  await store.update((j, c) => J.recordPart(j, 1, "\"gone-1\"", c));
  const cloud = fakeCloud({ expired: (up) => up === "gone", failPublish: (n) => n === 1 });
  const orig = globalThis.fetch;
  globalThis.fetch = cloud.fetch;
  try {
    await assert.rejects(Up.uploadFileToR2AndPublish(Object.assign({ file, journal: J.uploadAdapter(store) }, base)), /database is locked/);
    assert.equal(cloud.calls.init, 1, "started again after R2 answered 404");
    assert.deepEqual(cloud.calls.complete[0].parts.map((p) => p.ETag), ["\"up-1-1\"", "\"up-1-2\"", "\"up-1-3\""]);
    await store.flush();
    assert.equal(J.status(store.current()).stage, "uploaded");
    assert.ok(store.current().history.some((h) => h.event === "upload-cancelled"));

    const putsBefore = cloud.calls.puts.length;
    const out = await Up.uploadFileToR2AndPublish(Object.assign({ file, journal: J.uploadAdapter(store) }, base));
    assert.equal(out.success, true);
    assert.equal(cloud.calls.puts.length, putsBefore, "nothing uploaded again");
    assert.equal(cloud.calls.publish.length, 2);
    assert.equal(cloud.calls.publish[1].audio_url, "https://cdn.test/final-master.flac");
  } finally {
    globalThis.fetch = orig;
  }
});

test("without a journal a failed multipart upload is cancelled; files in the session folder are not copied into the queue", async () => {
  const Up = freshUploads();
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const { file } = masterFile(17);
  const cloud = fakeCloud({ failPart: () => true });
  const orig = globalThis.fetch;
  globalThis.fetch = cloud.fetch;
  try {
    await assert.rejects(Up.uploadFileToR2AndPublish(Object.assign({ file, stallLimitMs: 60, fileRef: { sessionDate: "2026-11-28", sessionUid: "s1", name: file.name } }, base)));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cloud.calls.abort, 1);
    const queued = Up.getPendingUploads();
    assert.equal(queued.length, 1);
    assert.equal(queued[0].blobKept, false);
    assert.deepEqual(queued[0].fileRef, { sessionDate: "2026-11-28", sessionUid: "s1", name: file.name });

    // Retry reopens the file from the session folder.
    const ok = fakeCloud();
    globalThis.fetch = ok.fetch;
    const results = await Up.retryPendingUploads({ csrfToken: "x", resolveFile: async (item) => (item.fileRef.name === file.name ? file : null) });
    assert.equal(results[0].success, true);
    assert.equal(Up.getPendingUploads().length, 0);
  } finally {
    globalThis.fetch = orig;
    delete globalThis.localStorage;
  }
});
