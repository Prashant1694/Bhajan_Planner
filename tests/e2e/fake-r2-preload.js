// Smoke-test server only (loaded with NODE_OPTIONS=--require): the server's own R2 calls (multipart start /
// complete / abort, listing) go to a tiny local fake instead of Cloudflare. Nothing leaves this computer.
// The browser never reaches R2 either: the smoke test maps the R2 host names to a closed local port.
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");

const LOG = path.join(process.env.E2E_FAKE_R2_LOG_DIR || process.cwd(), "fake-r2.log");
const log = (line) => { try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`); } catch (_) { } };
let port = 0;
let nextUpload = 1;
const uploads = new Map();

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    const u = new URL(req.url, "http://fake-r2");
    const key = decodeURIComponent(u.pathname.replace(/^\/+/, ""));
    const xml = (s) => { res.writeHead(200, { "Content-Type": "application/xml" }); res.end(`<?xml version="1.0" encoding="UTF-8"?>${s}`); };
    log(`${req.method} ${req.headers.host} ${req.url.slice(0, 160)} body=${body.length}`);
    if (req.method === "POST" && u.searchParams.has("uploads")) {
      const id = `e2e-upload-${nextUpload++}`;
      uploads.set(id, key);
      return xml(`<InitiateMultipartUploadResult><Bucket>e2e-bucket</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (req.method === "POST" && u.searchParams.has("uploadId")) {
      const parts = (body.match(/<Part>/g) || []).length;
      log(`complete ${u.searchParams.get("uploadId")} parts=${parts}`);
      return xml(`<CompleteMultipartUploadResult><Location>https://pub-e2e.example/${key}</Location><Bucket>e2e-bucket</Bucket><Key>${key}</Key><ETag>"e2e-complete"</ETag></CompleteMultipartUploadResult>`);
    }
    if (req.method === "DELETE" && u.searchParams.has("uploadId")) {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
      return xml(`<ListBucketResult><Name>e2e-bucket</Name><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>`);
    }
    res.writeHead(200, { ETag: '"e2e-etag"' });
    res.end("");
  });
});
server.listen(0, "127.0.0.1", () => { port = server.address().port; log(`fake R2 on ${port}`); });
server.unref();

const origRequest = https.request;
const origGet = https.get;
function isR2(o) {
  const host = String((o && (o.hostname || o.host)) || "");
  return /\.r2\.cloudflarestorage\.com$/i.test(host.replace(/:\d+$/, ""));
}
function redirect(args) {
  let [opts, cb] = args;
  if (typeof opts === "string" || opts instanceof URL) {
    const u = new URL(String(opts));
    opts = { protocol: u.protocol, hostname: u.hostname, path: u.pathname + u.search, method: "GET" };
  }
  if (!isR2(opts)) return null;
  const o = Object.assign({}, opts, { protocol: "http:", hostname: "127.0.0.1", host: "127.0.0.1", port, agent: undefined });
  delete o.servername;
  return http.request(o, cb);
}
https.request = function (...args) {
  return redirect(args) || origRequest.apply(this, args);
};
https.get = function (...args) {
  const r = redirect(args);
  if (r) { r.end(); return r; }
  return origGet.apply(this, args);
};
