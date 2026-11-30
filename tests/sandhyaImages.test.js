// Redesign R0.6: Swami's photos (public/images/swami/) are credited one by one in credits.json (author, licence,
// source, what was edited), every file is listed there and is what its name says (format, width), and each stays
// within the 120 KB image budget.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const DIR = path.join(__dirname, "..", "public", "images", "swami");
const { CREDITS, photo, srcset } = require("../services/photoCredits");

// Width and height from the file itself.
function dimensions(file) {
  const b = fs.readFileSync(path.join(DIR, file));
  if (file.endsWith(".webp")) {
    assert.equal(b.toString("ascii", 0, 4), "RIFF", file);
    assert.equal(b.toString("ascii", 8, 12), "WEBP", file);
    const chunk = b.toString("ascii", 12, 16);
    if (chunk === "VP8X") return { format: "webp", width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3), alpha: Boolean(b[20] & 0x10) };
    if (chunk === "VP8L") {
      const bits = b.readUInt32LE(21);
      return { format: "webp", width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff), alpha: Boolean((bits >> 28) & 1) };
    }
    return { format: "webp", width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff, alpha: false };
  }
  if (file.endsWith(".avif")) {
    assert.equal(b.toString("ascii", 4, 8), "ftyp", file);
    assert.match(b.toString("ascii", 8, 12), /^avi[fs]$/, file);
    const at = b.indexOf("ispe");
    assert.ok(at > 0, `${file} has its size box`);
    return { format: "avif", width: b.readUInt32BE(at + 8), height: b.readUInt32BE(at + 12), alpha: b.includes("urn:mpeg:mpegB:cicp:systems:auxiliary:alpha") };
  }
  throw new Error(`${file}: not a WebP or AVIF image`);
}

test("R0.6: every photo file is credited, and every credited file is there", () => {
  const onDisk = fs.readdirSync(DIR).filter((f) => f !== "credits.json").sort();
  const credited = CREDITS.photos.flatMap((p) => p.files).sort();
  assert.ok(onDisk.length > 0);
  assert.deepEqual(onDisk, credited);
});

test("R0.6: each credit names the author, the licence, the source and what was edited", () => {
  for (const p of CREDITS.photos) {
    for (const key of ["id", "title", "alt", "author", "licence", "edited"]) assert.ok(String(p[key] || "").trim(), `${p.id}: ${key}`);
    for (const key of ["licenceUrl", "source"]) assert.match(p[key], /^https:\/\/[^\s"<>]+$/, `${p.id}: ${key}`);
    assert.ok(p.alt.length >= 20 && !/^(image|photo|picture) of/i.test(p.alt), `${p.id}: a real description as alt text`);
  }
});

test("R0.6: each file is the format and width its name says, has transparency, and is within 120 KB", () => {
  for (const p of CREDITS.photos) {
    const heights = {};
    for (const file of p.files) {
      const size = fs.statSync(path.join(DIR, file)).size;
      assert.ok(size <= 120 * 1024, `${file}: ${size} bytes is over the 120 KB budget`);
      const [, width, ext] = file.match(/-(\d+)\.(webp|avif)$/);
      const d = dimensions(file);
      assert.equal(d.format, ext, file);
      assert.equal(d.width, Number(width), `${file} is ${width} px wide`);
      assert.ok(d.alpha, `${file} keeps the cut-out's transparency`);
      if (heights[width]) assert.equal(d.height, heights[width], `${file}: the same height in both formats`);
      heights[width] = d.height;
    }
    // 1x, 2x and 3x of the hero's 320 px, in both formats.
    for (const format of ["webp", "avif"]) {
      assert.equal(srcset(p.id, format), [320, 640, 960].map((w) => `/images/swami/${p.id}-${w}.${format} ${w}w`).join(", "));
    }
  }
  assert.equal(photo("no-such-photo"), null);
  assert.equal(srcset("no-such-photo", "webp"), "");
});
