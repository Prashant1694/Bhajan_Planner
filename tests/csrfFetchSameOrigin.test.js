// The global fetch wrapper adds the CSRF token to this site's own write requests only. Cross-origin
// requests (the presigned PUT to Cloudflare R2) must not carry it: it would leak the token and the extra
// header fails R2's CORS preflight, which is what broke "Upload to Cloudflare" in the end-to-end test.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadCsrfWrapper() {
  const src = fs.readFileSync(path.join(__dirname, "../public/js/script.js"), "utf8");
  const start = src.indexOf("function getGlobalCsrfToken()");
  const end = src.indexOf("// The theme (applyTheme, toggleTheme");
  assert.ok(start > 0 && end > start, "CSRF section of script.js found");
  const calls = [];
  const context = {
    URL,
    Headers,
    Request,
    window: {
      location: { origin: "http://localhost:5000", href: "http://localhost:5000/admin/live-stream" },
      csrfToken: "",
      fetch: (url, opts) => {
        calls.push({ url: String(url && url.url ? url.url : url), opts });
        return Promise.resolve({ ok: true });
      }
    },
    document: {
      querySelector: (sel) => (sel === 'meta[name="csrf-token"]' ? { getAttribute: () => "tok-123" } : null),
      addEventListener: () => {}
    }
  };
  vm.createContext(context);
  vm.runInContext(src.slice(start, end), context);
  return { fetch: context.window.fetch, calls };
}

const tokenOf = (opts) => {
  const h = opts && opts.headers;
  if (!h) return undefined;
  if (h instanceof Headers) return h.get("X-CSRF-Token") || undefined;
  return h["X-CSRF-Token"];
};

test("CSRF header: added to same-origin writes, never to other hosts", async () => {
  const { fetch, calls } = loadCsrfWrapper();
  await fetch("/api/admin/live-stream/r2/publish", { method: "POST", headers: { "Content-Type": "application/json" } });
  await fetch("http://localhost:5000/api/x", { method: "DELETE" });
  await fetch("https://acct.r2.cloudflarestorage.com/bucket/recordings/x/final-master.mp3?X-Amz-Signature=1", {
    method: "PUT",
    headers: { "Content-Type": "audio/mpeg" }
  });
  await fetch(new Request("https://example.org/upload", { method: "POST" }), { method: "POST" });
  await fetch("/api/read-only");

  assert.equal(tokenOf(calls[0].opts), "tok-123");
  assert.equal(tokenOf(calls[1].opts), "tok-123");
  assert.equal(tokenOf(calls[2].opts), undefined, "presigned R2 PUT carries no CSRF token");
  assert.equal(calls[2].opts.headers["Content-Type"], "audio/mpeg");
  assert.equal(tokenOf(calls[3].opts), undefined, "cross-origin Request object carries no CSRF token");
  assert.equal(tokenOf(calls[4].opts), undefined, "GET requests are untouched");
});
