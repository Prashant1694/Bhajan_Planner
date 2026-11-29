// Phase 5 (server): R2 upload service validation, upload rate limits, live relay health
// (dead broadcaster connections, stalled sources).
/* global setImmediate */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const WebSocket = require("ws");
const { setupTestDb } = require("./setup");

const R2_ENV = {
  CLOUDFLARE_R2_ACCOUNT_ID: "acc123",
  CLOUDFLARE_R2_ACCESS_KEY_ID: "key123",
  CLOUDFLARE_R2_SECRET_ACCESS_KEY: "sec123",
  CLOUDFLARE_R2_BUCKET_NAME: "session-recordings",
  CLOUDFLARE_R2_PUBLIC_URL: "https://pub-test.r2.dev"
};

function withR2Env(fn) {
  const saved = {};
  for (const k of Object.keys(R2_ENV)) {
    saved[k] = process.env[k];
    process.env[k] = R2_ENV[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const r2 = require("../services/r2UploadService");

function rejects400(fn, pattern) {
  try {
    const r = fn();
    if (r && typeof r.then === "function") return r.then(() => assert.fail("expected rejection"), (err) => check(err));
  } catch (err) {
    return check(err);
  }
  assert.fail("expected an UploadError");
  function check(err) {
    assert.ok(err instanceof r2.UploadError, `expected UploadError, got ${err && err.message}`);
    assert.equal(err.status, 400);
    if (pattern) assert.match(err.message, pattern);
  }
}

test("presign: only final audio under recordings/, valid multipart part numbers and upload ids", () => withR2Env(() => {
  rejects400(() => r2.presignUpload({ key: "sessions/2026-11-27/final-master.mp3" }), /recordings\//);
  rejects400(() => r2.presignUpload({ key: "index.html" }), /recordings\/|audio file/);
  rejects400(() => r2.presignUpload({ key: "recordings/2026-11-27/s/final-master.mp3", uploadId: "u1", partNumber: 0 }), /Part number/);
  rejects400(() => r2.presignUpload({ key: "recordings/2026-11-27/s/final-master.mp3", uploadId: "u1", partNumber: 10001 }), /Part number/);
  rejects400(() => r2.presignUpload({ key: "recordings/2026-11-27/s/final-master.mp3", uploadId: "bad id;", partNumber: 1 }), /upload id/);
  rejects400(() => r2.presignUpload({ key: "recordings/2026-11-27/s/final-master.mp3", method: "DELETE" }), /PUT/);

  // P2.18: the size (and a whole file's audio type) is signed into the URL; keys stay in their date's folder.
  const key = "recordings/2026-11-27/s1/final-master.mp3";
  rejects400(() => r2.presignUpload({ key, content_type: "audio/mpeg" }), /content_length/);
  rejects400(() => r2.presignUpload({ key, content_type: "audio/mpeg", content_length: 65 * 1024 * 1024 }), /64 MB/);
  rejects400(() => r2.presignUpload({ key, content_type: "text/html", content_length: 10 }), /audio/);
  rejects400(() => r2.presignUpload({ key, session_date: "2026-11-28", content_type: "audio/mpeg", content_length: 10 }), /date/);
  rejects400(() => r2.presignUpload({ key: "recordings/2026-11-27/../x/final-master.mp3", content_type: "audio/mpeg", content_length: 10 }), /recordings\//);

  const single = r2.presignUpload({ key, session_date: "2026-11-27", content_type: "audio/mpeg", content_length: 4096 });
  assert.equal(single.method, "PUT");
  assert.match(single.url, /final-master\.mp3/);
  assert.match(single.url, /X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost/);
  const part = r2.presignUpload({ key: "recordings/2026-11-27/s1/final-master.wav", uploadId: "mp-100", partNumber: 7, content_length: 8 * 1024 * 1024 });
  assert.match(part.url, /partNumber=7/);
  assert.match(part.url, /uploadId=mp-100/);
  assert.match(part.url, /X-Amz-SignedHeaders=content-length%3Bhost/);
}));

test("complete: parts must be ascending, unique and carry ETags", async () => {
  const base = { key: "recordings/2026-11-27/s1/final-master.wav", uploadId: "mp-100" };
  await rejects400(() => r2.completeUpload({ ...base, parts: [] }), /1 to/);
  await rejects400(() => r2.completeUpload({ ...base, parts: [{ PartNumber: 2, ETag: "a" }, { PartNumber: 1, ETag: "b" }] }), /ascending/);
  await rejects400(() => r2.completeUpload({ ...base, parts: [{ PartNumber: 1, ETag: "a" }, { PartNumber: 1, ETag: "b" }] }), /ascending/);
  await rejects400(() => r2.completeUpload({ ...base, parts: [{ PartNumber: 1 }] }), /ETag/);
  await rejects400(() => r2.completeUpload({ ...base, uploadId: "" , parts: [{ PartNumber: 1, ETag: "a" }] }), /upload id/);
  await rejects400(() => r2.completeUpload({ key: "recordings/2026-11-27/s1/Ch1_Vocals_DRY.wav", uploadId: "mp-1", parts: [{ PartNumber: 1, ETag: "a" }] }), /SSD/);
});

test("publish: validated before touching the database", async () => {
  const base = { session_date: "2026-11-27", storage_key: "recordings/2026-11-27/s1/final-master.mp3" };
  await rejects400(() => r2.publishSessionAudio({ ...base, audio_url: "javascript:alert(1)" }, {}), /http\(s\)/);
  await rejects400(() => r2.publishSessionAudio({ ...base, timestamps: new Array(501).fill({ bhajan_title: "x" }) }, {}), /500/);
  await rejects400(() => r2.publishSessionAudio({ ...base, file_size_bytes: 9 * 1024 ** 3 }, {}), /8 GB/);
  await rejects400(() => r2.publishSessionAudio({ ...base, artifact_role: "stem_ch1" }, {}), /final rendered master/);
  await rejects400(() => r2.publishSessionAudio({ session_date: "27-11-2026" }, {}), /session_date/);
});

test("upload rate limits are per admin session and separate from the general write limit", () => {
  const { r2UploadLimit, r2PresignLimit } = require("../middleware/security");
  assert.equal(typeof r2PresignLimit, "function");
  const run = (adminId) => {
    let status = 200;
    const res = { setHeader() { }, status(c) { status = c; return this; }, json() { return this; }, send() { return this; } };
    let nexted = false;
    r2UploadLimit({ session: { adminUserId: adminId }, path: "/api/admin/live-stream/r2/publish", headers: {}, ip: "1.2.3.4" }, res, () => { nexted = true; });
    return nexted ? 200 : status;
  };
  for (let i = 0; i < 120; i++) assert.equal(run(1), 200);
  assert.equal(run(1), 429, "121st call in 15 min is refused");
  assert.equal(run(2), 200, "another admin (same IP) has its own budget");
});

test("live relay: stalled source and dead broadcaster connection are detected", async () => {
  await setupTestDb();
  const live = require("../services/liveStreamService");
  live.__setRelayTimingForTest({ heartbeatMs: 80, stallMs: 150, watchdogMs: 25 });
  const server = http.createServer((req, res) => res.end());
  live.attachLiveStreamWebSocket(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const sse = [];
  const fakeSse = { write: (chunk) => sse.push(String(chunk)), on() { }, setHeader() { }, writeHead() { }, flushHeaders() { } };
  try {
    const { ingestToken } = await live.startStream({ title: "Relay health test" });
    assert.equal(live.getPublicState().sourceState, "waiting");
    live.addSseClient({ on() { } }, fakeSse);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live-stream/ingest?token=${encodeURIComponent(ingestToken)}`);
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    await wait(20);
    assert.equal(live.getPublicState().sourceState, "live");

    await wait(300); // connected, no audio
    assert.equal(live.getPublicState().sourceState, "stalled");
    assert.ok(sse.some((c) => c.includes('"sourceState":"stalled"')), "listeners are told");

    ws.send(Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]));
    await wait(30);
    assert.equal(live.getPublicState().sourceState, "live", "audio resumes -> live");

    // The laptop's network drops without closing the socket: stop reading so pings get no pong.
    ws._socket.pause();
    await wait(400);
    const st = live.getPublicState();
    assert.equal(st.broadcasterConnected, false, "dead connection terminated by the heartbeat");
    assert.equal(st.isLive, true, "the stream stays up during the reconnect grace period");
    assert.equal(st.sourceState, "waiting");
    ws.terminate();
  } finally {
    live.shutdownLiveStream();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((r) => setImmediate(r));
  }
});
