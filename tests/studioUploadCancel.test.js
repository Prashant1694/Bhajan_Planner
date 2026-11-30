// Audit P7.12: the final mix's upload. A part PUT that makes no progress is aborted and sent again (a stalled
// connection held the whole upload for good), and Cancel stops the upload: no part starts after it, the parts
// already sent stay in the session journal for the next Upload, and nothing goes on the retry queue.
/* global File, Response */
const test = require("node:test");
const assert = require("node:assert/strict");
const J = require("../public/js/live-stream-session-journal");

function freshUploads() {
  const p = require.resolve("../public/js/live-stream-r2-upload");
  delete require.cache[p];
  return require(p);
}

const MB = 1024 * 1024;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// A fake server and R2. putDelay(n, attempt) gives each part PUT's time in ms (Infinity: it never answers, only an
// abort ends it).
function fakeCloud(putDelay) {
  const calls = { puts: [], putStarts: [], complete: 0, publish: 0, abort: 0 };
  const attempts = new Map();
  const fetch = async (url, o = {}) => {
    const u = String(url);
    if (u.endsWith("/r2/upload-init")) return json({ success: true, uploadId: "up-1", key: JSON.parse(o.body).key });
    if (u.endsWith("/r2/presign")) {
      const b = JSON.parse(o.body);
      return json({ success: true, url: `https://r2.test/${b.uploadId}?part=${b.partNumber}`, key: b.key });
    }
    if (u.startsWith("https://r2.test/")) {
      const n = Number(u.split("part=")[1]);
      attempts.set(n, (attempts.get(n) || 0) + 1);
      calls.putStarts.push({ n, at: Date.now() });
      const ms = putDelay(n, attempts.get(n));
      await new Promise((resolve, reject) => {
        const t = Number.isFinite(ms) ? setTimeout(resolve, ms) : null;
        if (o.signal) {
          o.signal.addEventListener("abort", () => {
            if (t) clearTimeout(t);
            const err = new Error("The operation was aborted.");
            err.name = "AbortError";
            reject(err);
          });
        }
      });
      calls.puts.push(n);
      return new Response("", { status: 200, headers: { ETag: `"e-${n}"` } });
    }
    if (u.endsWith("/r2/upload-complete")) {
      calls.complete += 1;
      return json({ success: true, publicUrl: "https://cdn.test/final-master.flac" });
    }
    if (u.endsWith("/r2/upload-abort")) {
      calls.abort += 1;
      return json({ success: true });
    }
    if (u.endsWith("/r2/publish")) {
      calls.publish += 1;
      return json({ success: true, audio: { id: 3, title: "t", session_date: "2026-11-28" }, timestampCount: 1 });
    }
    throw new Error(`unexpected ${u}`);
  };
  return { fetch, calls, attempts };
}

function masterFile(mb) {
  return new File([new Uint8Array(Math.round(mb * MB))], "final-master.flac", { type: "audio/flac" });
}

async function journalStore() {
  const store = J.createStore({ read: async () => null, write: async () => true });
  await store.load({ sessionDate: "2026-11-28", sessionUid: "s1" });
  return store;
}

function withFakes(cloud, fn) {
  const origFetch = globalThis.fetch;
  const origStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const items = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k) => (items.has(k) ? items.get(k) : null), setItem: (k, v) => items.set(k, String(v)), removeItem: (k) => items.delete(k) }
  });
  globalThis.fetch = cloud.fetch;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = origFetch;
      if (origStorage) Object.defineProperty(globalThis, "localStorage", origStorage);
      else delete globalThis.localStorage;
    });
}

const base = { sessionDate: "2026-11-28", sessionUid: "s1", title: "t", durationSeconds: 60, timestamps: [], csrfToken: "x", retryBaseMs: 1, checksumSha256: "ab".repeat(32) };

test("P7.12: a part PUT that makes no progress is aborted and sent again; the upload finishes", { timeout: 15000 }, async () => {
  const Up = freshUploads();
  // Part 2's first attempt never answers.
  const cloud = fakeCloud((n, attempt) => (n === 2 && attempt === 1 ? Infinity : 5));
  await withFakes(cloud, async () => {
    const started = Date.now();
    const out = await Up.uploadFileToR2AndPublish(Object.assign({ file: masterFile(20), partTimeoutMs: 150 }, base));
    assert.ok(out.audioUrl, "published");
    assert.equal(cloud.attempts.get(2), 2, "part 2 was sent again after its timeout");
    assert.deepEqual(cloud.calls.puts.slice().sort(), [1, 2, 3]);
    assert.equal(cloud.calls.complete, 1);
    assert.ok(Date.now() - started < 5000, "the stalled part did not hold the upload");
  });
});

test("P7.12: Cancel stops the upload at once; the parts sent stay for the next Upload, nothing is queued", { timeout: 20000 }, async () => {
  const Up = freshUploads();
  const store = await journalStore();
  const file = masterFile(41); // 6 parts of 8 MB
  await store.update((j, c) => J.recordRender(j, { file: file.name, format: { id: "flac_24" }, bytes: file.size, sha256: "ab".repeat(32) }, c));
  const cloud = fakeCloud(() => 1500);
  await withFakes(cloud, async () => {
    const ctl = new AbortController();
    const run = Up.uploadFileToR2AndPublish(Object.assign({ file, journal: J.uploadAdapter(store), signal: ctl.signal, concurrency: 2 }, base));
    // Cancel once two parts are on R2.
    while (cloud.calls.puts.length < 2) await new Promise((r) => setTimeout(r, 5));
    const cancelledAt = Date.now();
    ctl.abort();
    await assert.rejects(run, (err) => err.cancelled === true && /cancelled/i.test(err.message));
    assert.ok(Date.now() - cancelledAt < 700, `the parts in flight stopped at once (${Date.now() - cancelledAt} ms)`);
    const lateStarts = cloud.calls.putStarts.filter((s) => s.at > cancelledAt);
    assert.equal(lateStarts.length, 0, "no part started after Cancel");
    assert.equal(cloud.calls.complete, 0);
    assert.equal(cloud.calls.publish, 0);
    assert.equal(cloud.calls.abort, 0, "the unfinished upload stays on R2 for the next Upload");
    assert.deepEqual(Up.getPendingUploads(), [], "a cancelled upload is not on the retry queue");
    const resume = J.uploadAdapter(store).resumable({ name: file.name, bytes: file.size, sha256: "ab".repeat(32) });
    assert.ok(resume && resume.parts.length >= 2, "the parts already sent are recorded");
  });
});

test("P7.12: a failed upload (not cancelled) still goes on the retry queue", { timeout: 15000 }, async () => {
  const Up = freshUploads();
  const cloud = fakeCloud(() => 5);
  const failing = async (url, o) => {
    if (String(url).endsWith("/r2/upload-init")) return json({ success: false, error: "R2 is not configured" }, 503);
    return cloud.fetch(url, o);
  };
  await withFakes({ fetch: failing }, async () => {
    await assert.rejects(Up.uploadFileToR2AndPublish(Object.assign({ file: masterFile(20) }, base)));
    assert.equal(Up.getPendingUploads().length, 1);
  });
});
