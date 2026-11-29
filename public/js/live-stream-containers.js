/**
 * File containers for the DAW's WebCodecs export. AudioEncoder hands out bare codec packets; these put them
 * into files a player opens, written progressively (a writer keeps one unfinished page or its sample
 * tables, never the file):
 *   createSha256()            incremental SHA-256 (FIPS 180-4): a 2 GB master is hashed as it is written
 *   createOggOpusWriter()     Opus packets -> Ogg pages (RFC 3533 framing, RFC 7845 Opus mapping)
 *   createM4aWriter()         raw AAC access units -> an 'M4A ' MP4 file (ISO/IEC 14496-12 and 14496-14)
 *   createMp3FrameSplitter()  MP3 bytes -> whole frames, to feed AudioDecoder for the quality check
 *
 * No DOM and no Node built-ins: loads in a page, a worker (importScripts) and Node. Tested in
 * tests/studioContainers.test.js against independent parsers and node:crypto.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStreamContainers = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const EMPTY = new Uint8Array(0);
  const TWO_32 = 0x100000000;

  // ---- bytes

  // Any binary input as a plain Uint8Array view, without copying. Plain views (not Node Buffers) also keep
  // the hot loops below monomorphic, which V8 needs to run them fast.
  function toBytes(data, what) {
    if (data instanceof Uint8Array && data.constructor === Uint8Array) return data;
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    const tag = Object.prototype.toString.call(data);
    if (tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]") {
      return new Uint8Array(data);
    }
    throw new TypeError(what + " must be a Uint8Array, an ArrayBuffer or an ArrayBufferView");
  }

  function concatBytes(parts) {
    if (parts.length === 0) return EMPTY;
    if (parts.length === 1) return parts[0];
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }

  const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

  let textEncoder = null;
  function utf8(s) {
    if (!textEncoder) textEncoder = new TextEncoder();
    return textEncoder.encode(String(s));
  }

  function startsWith(p, magic) {
    if (p.length < magic.length) return false;
    for (let i = 0; i < magic.length; i++) if (p[i] !== magic[i]) return false;
    return true;
  }

  // Typed-array stores keep the low 8 bits, so these need no masking.
  function writeU32LE(p, o, v) {
    p[o] = v;
    p[o + 1] = v >>> 8;
    p[o + 2] = v >>> 16;
    p[o + 3] = v >>> 24;
  }

  function writeU32BE(p, o, v) {
    p[o] = v >>> 24;
    p[o + 1] = v >>> 16;
    p[o + 2] = v >>> 8;
    p[o + 3] = v;
  }

  function wholeNumber(value, name, min, max) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) {
      throw new RangeError(name + " must be a whole number from " + min + " to " + max);
    }
    return n;
  }

  // ---- SHA-256 (FIPS 180-4)

  const SHA256_K = new Int32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);
  const SHA256_IV = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ];

  // Runs the compression function over every whole 64-byte block of p[pos, end) and returns where it
  // stopped. Written out instead of the textbook loop: the eight working variables are renamed from round to
  // round rather than shifted, and the message schedule lives in 16 locals updated in place, so V8 keeps
  // everything in registers. That is about 2.5 times the textbook loop's speed (~200 MB/s against ~80 MB/s
  // on a Ryzen 7 laptop). Rounds 0-15 are written once with their constants inline; each pass of the loop
  // first extends the schedule by 16 words, then runs 16 more rounds.
  // prettier-ignore
  function sha256Blocks(state, p, pos, end) {
    let h0 = state[0], h1 = state[1], h2 = state[2], h3 = state[3];
    let h4 = state[4], h5 = state[5], h6 = state[6], h7 = state[7];
    while (end - pos >= 64) {
      let w0 = (p[pos] << 24) | (p[pos + 1] << 16) | (p[pos + 2] << 8) | p[pos + 3];
      let w1 = (p[pos + 4] << 24) | (p[pos + 5] << 16) | (p[pos + 6] << 8) | p[pos + 7];
      let w2 = (p[pos + 8] << 24) | (p[pos + 9] << 16) | (p[pos + 10] << 8) | p[pos + 11];
      let w3 = (p[pos + 12] << 24) | (p[pos + 13] << 16) | (p[pos + 14] << 8) | p[pos + 15];
      let w4 = (p[pos + 16] << 24) | (p[pos + 17] << 16) | (p[pos + 18] << 8) | p[pos + 19];
      let w5 = (p[pos + 20] << 24) | (p[pos + 21] << 16) | (p[pos + 22] << 8) | p[pos + 23];
      let w6 = (p[pos + 24] << 24) | (p[pos + 25] << 16) | (p[pos + 26] << 8) | p[pos + 27];
      let w7 = (p[pos + 28] << 24) | (p[pos + 29] << 16) | (p[pos + 30] << 8) | p[pos + 31];
      let w8 = (p[pos + 32] << 24) | (p[pos + 33] << 16) | (p[pos + 34] << 8) | p[pos + 35];
      let w9 = (p[pos + 36] << 24) | (p[pos + 37] << 16) | (p[pos + 38] << 8) | p[pos + 39];
      let w10 = (p[pos + 40] << 24) | (p[pos + 41] << 16) | (p[pos + 42] << 8) | p[pos + 43];
      let w11 = (p[pos + 44] << 24) | (p[pos + 45] << 16) | (p[pos + 46] << 8) | p[pos + 47];
      let w12 = (p[pos + 48] << 24) | (p[pos + 49] << 16) | (p[pos + 50] << 8) | p[pos + 51];
      let w13 = (p[pos + 52] << 24) | (p[pos + 53] << 16) | (p[pos + 54] << 8) | p[pos + 55];
      let w14 = (p[pos + 56] << 24) | (p[pos + 57] << 16) | (p[pos + 58] << 8) | p[pos + 59];
      let w15 = (p[pos + 60] << 24) | (p[pos + 61] << 16) | (p[pos + 62] << 8) | p[pos + 63];
      pos += 64;
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7, t;
      t = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7)))) | 0;
      t = (t + (g ^ (e & (f ^ g))) + 0x428a2f98 + w0) | 0;
      d = (d + t) | 0;
      h = (t + (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10)))) | 0;
      h = (h + ((a & b) | (c & (a | b)))) | 0;
      t = (g + (((d >>> 6) | (d << 26)) ^ ((d >>> 11) | (d << 21)) ^ ((d >>> 25) | (d << 7)))) | 0;
      t = (t + (f ^ (d & (e ^ f))) + 0x71374491 + w1) | 0;
      c = (c + t) | 0;
      g = (t + (((h >>> 2) | (h << 30)) ^ ((h >>> 13) | (h << 19)) ^ ((h >>> 22) | (h << 10)))) | 0;
      g = (g + ((h & a) | (b & (h | a)))) | 0;
      t = (f + (((c >>> 6) | (c << 26)) ^ ((c >>> 11) | (c << 21)) ^ ((c >>> 25) | (c << 7)))) | 0;
      t = (t + (e ^ (c & (d ^ e))) + 0xb5c0fbcf + w2) | 0;
      b = (b + t) | 0;
      f = (t + (((g >>> 2) | (g << 30)) ^ ((g >>> 13) | (g << 19)) ^ ((g >>> 22) | (g << 10)))) | 0;
      f = (f + ((g & h) | (a & (g | h)))) | 0;
      t = (e + (((b >>> 6) | (b << 26)) ^ ((b >>> 11) | (b << 21)) ^ ((b >>> 25) | (b << 7)))) | 0;
      t = (t + (d ^ (b & (c ^ d))) + 0xe9b5dba5 + w3) | 0;
      a = (a + t) | 0;
      e = (t + (((f >>> 2) | (f << 30)) ^ ((f >>> 13) | (f << 19)) ^ ((f >>> 22) | (f << 10)))) | 0;
      e = (e + ((f & g) | (h & (f | g)))) | 0;
      t = (d + (((a >>> 6) | (a << 26)) ^ ((a >>> 11) | (a << 21)) ^ ((a >>> 25) | (a << 7)))) | 0;
      t = (t + (c ^ (a & (b ^ c))) + 0x3956c25b + w4) | 0;
      h = (h + t) | 0;
      d = (t + (((e >>> 2) | (e << 30)) ^ ((e >>> 13) | (e << 19)) ^ ((e >>> 22) | (e << 10)))) | 0;
      d = (d + ((e & f) | (g & (e | f)))) | 0;
      t = (c + (((h >>> 6) | (h << 26)) ^ ((h >>> 11) | (h << 21)) ^ ((h >>> 25) | (h << 7)))) | 0;
      t = (t + (b ^ (h & (a ^ b))) + 0x59f111f1 + w5) | 0;
      g = (g + t) | 0;
      c = (t + (((d >>> 2) | (d << 30)) ^ ((d >>> 13) | (d << 19)) ^ ((d >>> 22) | (d << 10)))) | 0;
      c = (c + ((d & e) | (f & (d | e)))) | 0;
      t = (b + (((g >>> 6) | (g << 26)) ^ ((g >>> 11) | (g << 21)) ^ ((g >>> 25) | (g << 7)))) | 0;
      t = (t + (a ^ (g & (h ^ a))) + 0x923f82a4 + w6) | 0;
      f = (f + t) | 0;
      b = (t + (((c >>> 2) | (c << 30)) ^ ((c >>> 13) | (c << 19)) ^ ((c >>> 22) | (c << 10)))) | 0;
      b = (b + ((c & d) | (e & (c | d)))) | 0;
      t = (a + (((f >>> 6) | (f << 26)) ^ ((f >>> 11) | (f << 21)) ^ ((f >>> 25) | (f << 7)))) | 0;
      t = (t + (h ^ (f & (g ^ h))) + 0xab1c5ed5 + w7) | 0;
      e = (e + t) | 0;
      a = (t + (((b >>> 2) | (b << 30)) ^ ((b >>> 13) | (b << 19)) ^ ((b >>> 22) | (b << 10)))) | 0;
      a = (a + ((b & c) | (d & (b | c)))) | 0;
      t = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7)))) | 0;
      t = (t + (g ^ (e & (f ^ g))) + 0xd807aa98 + w8) | 0;
      d = (d + t) | 0;
      h = (t + (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10)))) | 0;
      h = (h + ((a & b) | (c & (a | b)))) | 0;
      t = (g + (((d >>> 6) | (d << 26)) ^ ((d >>> 11) | (d << 21)) ^ ((d >>> 25) | (d << 7)))) | 0;
      t = (t + (f ^ (d & (e ^ f))) + 0x12835b01 + w9) | 0;
      c = (c + t) | 0;
      g = (t + (((h >>> 2) | (h << 30)) ^ ((h >>> 13) | (h << 19)) ^ ((h >>> 22) | (h << 10)))) | 0;
      g = (g + ((h & a) | (b & (h | a)))) | 0;
      t = (f + (((c >>> 6) | (c << 26)) ^ ((c >>> 11) | (c << 21)) ^ ((c >>> 25) | (c << 7)))) | 0;
      t = (t + (e ^ (c & (d ^ e))) + 0x243185be + w10) | 0;
      b = (b + t) | 0;
      f = (t + (((g >>> 2) | (g << 30)) ^ ((g >>> 13) | (g << 19)) ^ ((g >>> 22) | (g << 10)))) | 0;
      f = (f + ((g & h) | (a & (g | h)))) | 0;
      t = (e + (((b >>> 6) | (b << 26)) ^ ((b >>> 11) | (b << 21)) ^ ((b >>> 25) | (b << 7)))) | 0;
      t = (t + (d ^ (b & (c ^ d))) + 0x550c7dc3 + w11) | 0;
      a = (a + t) | 0;
      e = (t + (((f >>> 2) | (f << 30)) ^ ((f >>> 13) | (f << 19)) ^ ((f >>> 22) | (f << 10)))) | 0;
      e = (e + ((f & g) | (h & (f | g)))) | 0;
      t = (d + (((a >>> 6) | (a << 26)) ^ ((a >>> 11) | (a << 21)) ^ ((a >>> 25) | (a << 7)))) | 0;
      t = (t + (c ^ (a & (b ^ c))) + 0x72be5d74 + w12) | 0;
      h = (h + t) | 0;
      d = (t + (((e >>> 2) | (e << 30)) ^ ((e >>> 13) | (e << 19)) ^ ((e >>> 22) | (e << 10)))) | 0;
      d = (d + ((e & f) | (g & (e | f)))) | 0;
      t = (c + (((h >>> 6) | (h << 26)) ^ ((h >>> 11) | (h << 21)) ^ ((h >>> 25) | (h << 7)))) | 0;
      t = (t + (b ^ (h & (a ^ b))) + 0x80deb1fe + w13) | 0;
      g = (g + t) | 0;
      c = (t + (((d >>> 2) | (d << 30)) ^ ((d >>> 13) | (d << 19)) ^ ((d >>> 22) | (d << 10)))) | 0;
      c = (c + ((d & e) | (f & (d | e)))) | 0;
      t = (b + (((g >>> 6) | (g << 26)) ^ ((g >>> 11) | (g << 21)) ^ ((g >>> 25) | (g << 7)))) | 0;
      t = (t + (a ^ (g & (h ^ a))) + 0x9bdc06a7 + w14) | 0;
      f = (f + t) | 0;
      b = (t + (((c >>> 2) | (c << 30)) ^ ((c >>> 13) | (c << 19)) ^ ((c >>> 22) | (c << 10)))) | 0;
      b = (b + ((c & d) | (e & (c | d)))) | 0;
      t = (a + (((f >>> 6) | (f << 26)) ^ ((f >>> 11) | (f << 21)) ^ ((f >>> 25) | (f << 7)))) | 0;
      t = (t + (h ^ (f & (g ^ h))) + 0xc19bf174 + w15) | 0;
      e = (e + t) | 0;
      a = (t + (((b >>> 2) | (b << 30)) ^ ((b >>> 13) | (b << 19)) ^ ((b >>> 22) | (b << 10)))) | 0;
      a = (a + ((b & c) | (d & (b | c)))) | 0;
      for (let r = 16; r < 64; r += 16) {
        w0 = (w0 + w9 + (((w1 >>> 7) | (w1 << 25)) ^ ((w1 >>> 18) | (w1 << 14)) ^ (w1 >>> 3))) | 0;
        w0 = (w0 + (((w14 >>> 17) | (w14 << 15)) ^ ((w14 >>> 19) | (w14 << 13)) ^ (w14 >>> 10))) | 0;
        w1 = (w1 + w10 + (((w2 >>> 7) | (w2 << 25)) ^ ((w2 >>> 18) | (w2 << 14)) ^ (w2 >>> 3))) | 0;
        w1 = (w1 + (((w15 >>> 17) | (w15 << 15)) ^ ((w15 >>> 19) | (w15 << 13)) ^ (w15 >>> 10))) | 0;
        w2 = (w2 + w11 + (((w3 >>> 7) | (w3 << 25)) ^ ((w3 >>> 18) | (w3 << 14)) ^ (w3 >>> 3))) | 0;
        w2 = (w2 + (((w0 >>> 17) | (w0 << 15)) ^ ((w0 >>> 19) | (w0 << 13)) ^ (w0 >>> 10))) | 0;
        w3 = (w3 + w12 + (((w4 >>> 7) | (w4 << 25)) ^ ((w4 >>> 18) | (w4 << 14)) ^ (w4 >>> 3))) | 0;
        w3 = (w3 + (((w1 >>> 17) | (w1 << 15)) ^ ((w1 >>> 19) | (w1 << 13)) ^ (w1 >>> 10))) | 0;
        w4 = (w4 + w13 + (((w5 >>> 7) | (w5 << 25)) ^ ((w5 >>> 18) | (w5 << 14)) ^ (w5 >>> 3))) | 0;
        w4 = (w4 + (((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10))) | 0;
        w5 = (w5 + w14 + (((w6 >>> 7) | (w6 << 25)) ^ ((w6 >>> 18) | (w6 << 14)) ^ (w6 >>> 3))) | 0;
        w5 = (w5 + (((w3 >>> 17) | (w3 << 15)) ^ ((w3 >>> 19) | (w3 << 13)) ^ (w3 >>> 10))) | 0;
        w6 = (w6 + w15 + (((w7 >>> 7) | (w7 << 25)) ^ ((w7 >>> 18) | (w7 << 14)) ^ (w7 >>> 3))) | 0;
        w6 = (w6 + (((w4 >>> 17) | (w4 << 15)) ^ ((w4 >>> 19) | (w4 << 13)) ^ (w4 >>> 10))) | 0;
        w7 = (w7 + w0 + (((w8 >>> 7) | (w8 << 25)) ^ ((w8 >>> 18) | (w8 << 14)) ^ (w8 >>> 3))) | 0;
        w7 = (w7 + (((w5 >>> 17) | (w5 << 15)) ^ ((w5 >>> 19) | (w5 << 13)) ^ (w5 >>> 10))) | 0;
        w8 = (w8 + w1 + (((w9 >>> 7) | (w9 << 25)) ^ ((w9 >>> 18) | (w9 << 14)) ^ (w9 >>> 3))) | 0;
        w8 = (w8 + (((w6 >>> 17) | (w6 << 15)) ^ ((w6 >>> 19) | (w6 << 13)) ^ (w6 >>> 10))) | 0;
        w9 = (w9 + w2 + (((w10 >>> 7) | (w10 << 25)) ^ ((w10 >>> 18) | (w10 << 14)) ^ (w10 >>> 3))) | 0;
        w9 = (w9 + (((w7 >>> 17) | (w7 << 15)) ^ ((w7 >>> 19) | (w7 << 13)) ^ (w7 >>> 10))) | 0;
        w10 = (w10 + w3 + (((w11 >>> 7) | (w11 << 25)) ^ ((w11 >>> 18) | (w11 << 14)) ^ (w11 >>> 3))) | 0;
        w10 = (w10 + (((w8 >>> 17) | (w8 << 15)) ^ ((w8 >>> 19) | (w8 << 13)) ^ (w8 >>> 10))) | 0;
        w11 = (w11 + w4 + (((w12 >>> 7) | (w12 << 25)) ^ ((w12 >>> 18) | (w12 << 14)) ^ (w12 >>> 3))) | 0;
        w11 = (w11 + (((w9 >>> 17) | (w9 << 15)) ^ ((w9 >>> 19) | (w9 << 13)) ^ (w9 >>> 10))) | 0;
        w12 = (w12 + w5 + (((w13 >>> 7) | (w13 << 25)) ^ ((w13 >>> 18) | (w13 << 14)) ^ (w13 >>> 3))) | 0;
        w12 = (w12 + (((w10 >>> 17) | (w10 << 15)) ^ ((w10 >>> 19) | (w10 << 13)) ^ (w10 >>> 10))) | 0;
        w13 = (w13 + w6 + (((w14 >>> 7) | (w14 << 25)) ^ ((w14 >>> 18) | (w14 << 14)) ^ (w14 >>> 3))) | 0;
        w13 = (w13 + (((w11 >>> 17) | (w11 << 15)) ^ ((w11 >>> 19) | (w11 << 13)) ^ (w11 >>> 10))) | 0;
        w14 = (w14 + w7 + (((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3))) | 0;
        w14 = (w14 + (((w12 >>> 17) | (w12 << 15)) ^ ((w12 >>> 19) | (w12 << 13)) ^ (w12 >>> 10))) | 0;
        w15 = (w15 + w8 + (((w0 >>> 7) | (w0 << 25)) ^ ((w0 >>> 18) | (w0 << 14)) ^ (w0 >>> 3))) | 0;
        w15 = (w15 + (((w13 >>> 17) | (w13 << 15)) ^ ((w13 >>> 19) | (w13 << 13)) ^ (w13 >>> 10))) | 0;
        t = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7)))) | 0;
        t = (t + (g ^ (e & (f ^ g))) + SHA256_K[r] + w0) | 0;
        d = (d + t) | 0;
        h = (t + (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10)))) | 0;
        h = (h + ((a & b) | (c & (a | b)))) | 0;
        t = (g + (((d >>> 6) | (d << 26)) ^ ((d >>> 11) | (d << 21)) ^ ((d >>> 25) | (d << 7)))) | 0;
        t = (t + (f ^ (d & (e ^ f))) + SHA256_K[r + 1] + w1) | 0;
        c = (c + t) | 0;
        g = (t + (((h >>> 2) | (h << 30)) ^ ((h >>> 13) | (h << 19)) ^ ((h >>> 22) | (h << 10)))) | 0;
        g = (g + ((h & a) | (b & (h | a)))) | 0;
        t = (f + (((c >>> 6) | (c << 26)) ^ ((c >>> 11) | (c << 21)) ^ ((c >>> 25) | (c << 7)))) | 0;
        t = (t + (e ^ (c & (d ^ e))) + SHA256_K[r + 2] + w2) | 0;
        b = (b + t) | 0;
        f = (t + (((g >>> 2) | (g << 30)) ^ ((g >>> 13) | (g << 19)) ^ ((g >>> 22) | (g << 10)))) | 0;
        f = (f + ((g & h) | (a & (g | h)))) | 0;
        t = (e + (((b >>> 6) | (b << 26)) ^ ((b >>> 11) | (b << 21)) ^ ((b >>> 25) | (b << 7)))) | 0;
        t = (t + (d ^ (b & (c ^ d))) + SHA256_K[r + 3] + w3) | 0;
        a = (a + t) | 0;
        e = (t + (((f >>> 2) | (f << 30)) ^ ((f >>> 13) | (f << 19)) ^ ((f >>> 22) | (f << 10)))) | 0;
        e = (e + ((f & g) | (h & (f | g)))) | 0;
        t = (d + (((a >>> 6) | (a << 26)) ^ ((a >>> 11) | (a << 21)) ^ ((a >>> 25) | (a << 7)))) | 0;
        t = (t + (c ^ (a & (b ^ c))) + SHA256_K[r + 4] + w4) | 0;
        h = (h + t) | 0;
        d = (t + (((e >>> 2) | (e << 30)) ^ ((e >>> 13) | (e << 19)) ^ ((e >>> 22) | (e << 10)))) | 0;
        d = (d + ((e & f) | (g & (e | f)))) | 0;
        t = (c + (((h >>> 6) | (h << 26)) ^ ((h >>> 11) | (h << 21)) ^ ((h >>> 25) | (h << 7)))) | 0;
        t = (t + (b ^ (h & (a ^ b))) + SHA256_K[r + 5] + w5) | 0;
        g = (g + t) | 0;
        c = (t + (((d >>> 2) | (d << 30)) ^ ((d >>> 13) | (d << 19)) ^ ((d >>> 22) | (d << 10)))) | 0;
        c = (c + ((d & e) | (f & (d | e)))) | 0;
        t = (b + (((g >>> 6) | (g << 26)) ^ ((g >>> 11) | (g << 21)) ^ ((g >>> 25) | (g << 7)))) | 0;
        t = (t + (a ^ (g & (h ^ a))) + SHA256_K[r + 6] + w6) | 0;
        f = (f + t) | 0;
        b = (t + (((c >>> 2) | (c << 30)) ^ ((c >>> 13) | (c << 19)) ^ ((c >>> 22) | (c << 10)))) | 0;
        b = (b + ((c & d) | (e & (c | d)))) | 0;
        t = (a + (((f >>> 6) | (f << 26)) ^ ((f >>> 11) | (f << 21)) ^ ((f >>> 25) | (f << 7)))) | 0;
        t = (t + (h ^ (f & (g ^ h))) + SHA256_K[r + 7] + w7) | 0;
        e = (e + t) | 0;
        a = (t + (((b >>> 2) | (b << 30)) ^ ((b >>> 13) | (b << 19)) ^ ((b >>> 22) | (b << 10)))) | 0;
        a = (a + ((b & c) | (d & (b | c)))) | 0;
        t = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7)))) | 0;
        t = (t + (g ^ (e & (f ^ g))) + SHA256_K[r + 8] + w8) | 0;
        d = (d + t) | 0;
        h = (t + (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10)))) | 0;
        h = (h + ((a & b) | (c & (a | b)))) | 0;
        t = (g + (((d >>> 6) | (d << 26)) ^ ((d >>> 11) | (d << 21)) ^ ((d >>> 25) | (d << 7)))) | 0;
        t = (t + (f ^ (d & (e ^ f))) + SHA256_K[r + 9] + w9) | 0;
        c = (c + t) | 0;
        g = (t + (((h >>> 2) | (h << 30)) ^ ((h >>> 13) | (h << 19)) ^ ((h >>> 22) | (h << 10)))) | 0;
        g = (g + ((h & a) | (b & (h | a)))) | 0;
        t = (f + (((c >>> 6) | (c << 26)) ^ ((c >>> 11) | (c << 21)) ^ ((c >>> 25) | (c << 7)))) | 0;
        t = (t + (e ^ (c & (d ^ e))) + SHA256_K[r + 10] + w10) | 0;
        b = (b + t) | 0;
        f = (t + (((g >>> 2) | (g << 30)) ^ ((g >>> 13) | (g << 19)) ^ ((g >>> 22) | (g << 10)))) | 0;
        f = (f + ((g & h) | (a & (g | h)))) | 0;
        t = (e + (((b >>> 6) | (b << 26)) ^ ((b >>> 11) | (b << 21)) ^ ((b >>> 25) | (b << 7)))) | 0;
        t = (t + (d ^ (b & (c ^ d))) + SHA256_K[r + 11] + w11) | 0;
        a = (a + t) | 0;
        e = (t + (((f >>> 2) | (f << 30)) ^ ((f >>> 13) | (f << 19)) ^ ((f >>> 22) | (f << 10)))) | 0;
        e = (e + ((f & g) | (h & (f | g)))) | 0;
        t = (d + (((a >>> 6) | (a << 26)) ^ ((a >>> 11) | (a << 21)) ^ ((a >>> 25) | (a << 7)))) | 0;
        t = (t + (c ^ (a & (b ^ c))) + SHA256_K[r + 12] + w12) | 0;
        h = (h + t) | 0;
        d = (t + (((e >>> 2) | (e << 30)) ^ ((e >>> 13) | (e << 19)) ^ ((e >>> 22) | (e << 10)))) | 0;
        d = (d + ((e & f) | (g & (e | f)))) | 0;
        t = (c + (((h >>> 6) | (h << 26)) ^ ((h >>> 11) | (h << 21)) ^ ((h >>> 25) | (h << 7)))) | 0;
        t = (t + (b ^ (h & (a ^ b))) + SHA256_K[r + 13] + w13) | 0;
        g = (g + t) | 0;
        c = (t + (((d >>> 2) | (d << 30)) ^ ((d >>> 13) | (d << 19)) ^ ((d >>> 22) | (d << 10)))) | 0;
        c = (c + ((d & e) | (f & (d | e)))) | 0;
        t = (b + (((g >>> 6) | (g << 26)) ^ ((g >>> 11) | (g << 21)) ^ ((g >>> 25) | (g << 7)))) | 0;
        t = (t + (a ^ (g & (h ^ a))) + SHA256_K[r + 14] + w14) | 0;
        f = (f + t) | 0;
        b = (t + (((c >>> 2) | (c << 30)) ^ ((c >>> 13) | (c << 19)) ^ ((c >>> 22) | (c << 10)))) | 0;
        b = (b + ((c & d) | (e & (c | d)))) | 0;
        t = (a + (((f >>> 6) | (f << 26)) ^ ((f >>> 11) | (f << 21)) ^ ((f >>> 25) | (f << 7)))) | 0;
        t = (t + (h ^ (f & (g ^ h))) + SHA256_K[r + 15] + w15) | 0;
        e = (e + t) | 0;
        a = (t + (((b >>> 2) | (b << 30)) ^ ((b >>> 13) | (b << 19)) ^ ((b >>> 22) | (b << 10)))) | 0;
        a = (a + ((b & c) | (d & (b | c)))) | 0;
      }
      h0 = (h0 + a) | 0;
      h1 = (h1 + b) | 0;
      h2 = (h2 + c) | 0;
      h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0;
      h5 = (h5 + f) | 0;
      h6 = (h6 + g) | 0;
      h7 = (h7 + h) | 0;
    }
    state[0] = h0;
    state[1] = h1;
    state[2] = h2;
    state[3] = h3;
    state[4] = h4;
    state[5] = h5;
    state[6] = h6;
    state[7] = h7;
    return pos;
  }

  /** Incremental SHA-256: update(bytes) any number of times, then digestHex() once (a second call repeats). */
  function createSha256() {
    const state = new Int32Array(SHA256_IV);
    const block = new Uint8Array(64); // a partial block carried between updates
    let fill = 0;
    let total = 0; // bytes hashed (exact far beyond any file size)
    let hex = null;

    const api = {
      update(data) {
        if (hex !== null) throw new Error("SHA-256: update() after digestHex()");
        const p = toBytes(data, "SHA-256 input");
        const n = p.length;
        total += n;
        let pos = 0;
        if (fill > 0) {
          pos = Math.min(64 - fill, n);
          block.set(p.subarray(0, pos), fill);
          fill += pos;
          if (fill < 64) return api;
          sha256Blocks(state, block, 0, 64);
          fill = 0;
        }
        pos = sha256Blocks(state, p, pos, n);
        if (pos < n) {
          block.set(p.subarray(pos), 0);
          fill = n - pos;
        }
        return api;
      },
      digestHex() {
        if (hex !== null) return hex;
        // Padding: a 1 bit, zeros, then the message length in bits as a 64-bit big-endian number
        block[fill] = 0x80;
        block.fill(0, fill + 1);
        if (fill >= 56) {
          sha256Blocks(state, block, 0, 64);
          block.fill(0);
        }
        writeU32BE(block, 56, Math.floor(total / 0x20000000));
        writeU32BE(block, 60, (total % 0x20000000) * 8);
        sha256Blocks(state, block, 0, 64);
        hex = "";
        for (let i = 0; i < 8; i++) hex += (state[i] >>> 0).toString(16).padStart(8, "0");
        return hex;
      }
    };
    return api;
  }

  // ---- Ogg Opus (RFC 3533 pages, RFC 7845 headers and granule positions)

  // Ogg's CRC-32: polynomial 0x04C11DB7 fed most significant bit first, initial value 0, no final xor.
  const OGG_CRC_TABLE = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    OGG_CRC_TABLE[i] = r;
  }

  function oggCrc(p, start, end) {
    let crc = 0;
    for (let i = start; i < end; i++) {
      crc = (crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ p[i]) & 0xff];
    }
    return crc >>> 0;
  }

  /** The Ogg page checksum of `bytes`, as an unsigned 32-bit number. */
  function crc32Ogg(bytes) {
    const p = toBytes(bytes, "crc32Ogg input");
    return oggCrc(p, 0, p.length);
  }

  const OGGS = ascii("OggS");
  const OPUS_HEAD = ascii("OpusHead");
  const OPUS_TAGS = ascii("OpusTags");

  /**
   * Reads an OpusHead packet (WebCodecs' decoderConfig.description for Opus, or page 0 of an Ogg Opus file).
   * outputGain is the stored Q7.8 value (256 = +1 dB). Throws if the bytes are not an OpusHead.
   */
  function parseOpusHead(data) {
    const h = toBytes(data, "OpusHead");
    if (h.length < 19 || !startsWith(h, OPUS_HEAD)) throw new Error("not an OpusHead packet");
    const version = h[8];
    // RFC 7845: a different major version (the high four bits) is not compatible
    if (version >> 4 !== 0) throw new Error("unsupported OpusHead version " + version);
    const channels = h[9];
    const mappingFamily = h[18];
    if (channels === 0) throw new Error("OpusHead has no channels");
    const mapped = mappingFamily !== 0; // families other than 0 carry a channel map
    if (!mapped && channels > 2) throw new Error("OpusHead family 0 is mono or stereo");
    if (mapped && h.length < 21 + channels) throw new Error("OpusHead lacks its channel map");
    return {
      version,
      channels,
      preSkip: h[10] | (h[11] << 8),
      inputSampleRate: (h[12] | (h[13] << 8) | (h[14] << 16) | (h[15] << 24)) >>> 0,
      outputGain: ((h[16] | (h[17] << 8)) << 16) >> 16,
      mappingFamily
    };
  }

  function buildOpusHead(channels, preSkip, inputSampleRate, outputGain) {
    const h = new Uint8Array(19);
    h.set(OPUS_HEAD, 0);
    h[8] = 1; // version
    h[9] = channels;
    h[10] = preSkip;
    h[11] = preSkip >>> 8;
    writeU32LE(h, 12, inputSampleRate);
    h[16] = outputGain;
    h[17] = outputGain >> 8;
    h[18] = 0; // mapping family 0: mono or stereo, no channel map
    return h;
  }

  // OpusTags: vendor string, then "KEY=value" comments (Vorbis comment rules: the key is printable ASCII
  // without '='). An array value gives one comment per element; null and undefined values are left out.
  function buildOpusTags(vendor, tags) {
    const vendorBytes = utf8(vendor);
    const comments = [];
    for (const key of Object.keys(tags || {})) {
      if (!/^[\x20-\x3c\x3e-\x7d]+$/.test(key)) {
        throw new TypeError('Ogg Opus: bad tag name "' + key + '"');
      }
      const values = Array.isArray(tags[key]) ? tags[key] : [tags[key]];
      for (const v of values) if (v != null) comments.push(utf8(key + "=" + v));
    }
    let size = 8 + 4 + vendorBytes.length + 4;
    for (const c of comments) size += 4 + c.length;
    const out = new Uint8Array(size);
    out.set(OPUS_TAGS, 0);
    let o = 8;
    writeU32LE(out, o, vendorBytes.length);
    out.set(vendorBytes, o + 4);
    o += 4 + vendorBytes.length;
    writeU32LE(out, o, comments.length);
    o += 4;
    for (const c of comments) {
      writeU32LE(out, o, c.length);
      out.set(c, o + 4);
      o += 4 + c.length;
    }
    return out;
  }

  const FLAG_CONTINUED = 1;
  const FLAG_BOS = 2;
  const FLAG_EOS = 4;

  /**
   * Ogg Opus, page by page. options: channels (2), preSkip (312), inputSampleRate (48000), outputGain
   * (Q7.8, 0), or opusHead (WebCodecs' OpusHead, copied byte for byte; it overrides those four), serial
   * (random), vendor ("Bhajan Planner"), tags ({ KEY: value | [values] }), maxPageDurationMs (1000).
   * header() -> bytes of the two header pages; packet(bytes, samples48k) -> bytes of the pages it completed
   * (often none); finish(totalInputSamples) -> the last page, flagged end-of-stream. Append them in order.
   *
   * Granule positions follow RFC 7845: a page's granule is the number of 48 kHz samples decoded up to the
   * end of its last completed packet, counted from the start of the stream (so it includes the pre-skip
   * samples); a page on which no packet ends has -1. The last page's granule is preSkip + totalInputSamples,
   * which makes a decoder drop the encoder's padding at the end and return exactly the input's length.
   */
  function createOggOpusWriter(options) {
    const o = options || {};
    let head;
    if (o.opusHead != null) {
      head = toBytes(o.opusHead, "opusHead").slice();
    } else {
      head = buildOpusHead(
        o.channels == null ? 2 : wholeNumber(o.channels, "channels", 1, 2),
        o.preSkip == null ? 312 : wholeNumber(o.preSkip, "preSkip", 0, 65535),
        o.inputSampleRate == null
          ? 48000
          : wholeNumber(o.inputSampleRate, "inputSampleRate", 0, TWO_32 - 1),
        o.outputGain == null ? 0 : wholeNumber(o.outputGain, "outputGain", -32768, 32767)
      );
    }
    const preSkip = parseOpusHead(head).preSkip;
    const tagsPacket = buildOpusTags(o.vendor == null ? "Bhajan Planner" : o.vendor, o.tags);
    const serial =
      o.serial == null
        ? Math.floor(Math.random() * TWO_32)
        : wholeNumber(o.serial, "serial", -0x80000000, TWO_32 - 1) >>> 0;
    const maxPageMs = o.maxPageDurationMs == null ? 1000 : Number(o.maxPageDurationMs);
    if (!(maxPageMs >= 0)) throw new RangeError("maxPageDurationMs must be 0 or more");
    const maxPageSamples = Math.round(maxPageMs * 48);

    // The page being filled: lacing values, the granule at each value that ends a packet (-1 elsewhere),
    // and the packet bytes.
    let lacing = new Uint8Array(512);
    let ends = new Float64Array(512);
    let count = 0;
    let body = new Uint8Array(16384);
    let bodyLen = 0;
    let continued = false; // the pending data begins inside a packet started on an earlier page
    let pageSamples = 0; // samples of the packets that end in the pending data
    let sequence = 0;
    let granule = 0; // samples of every packet so far
    let lastGranule = 0; // granule of the latest page on which a packet ended
    let stage = "new";

    function append(bytes, granuleAtEnd) {
      const segs = Math.floor(bytes.length / 255) + 1;
      if (count + segs > lacing.length) {
        const cap = Math.max(lacing.length * 2, count + segs);
        const l2 = new Uint8Array(cap);
        l2.set(lacing.subarray(0, count));
        lacing = l2;
        const e2 = new Float64Array(cap);
        e2.set(ends.subarray(0, count));
        ends = e2;
      }
      if (bodyLen + bytes.length > body.length) {
        const b2 = new Uint8Array(Math.max(body.length * 2, bodyLen + bytes.length));
        b2.set(body.subarray(0, bodyLen));
        body = b2;
      }
      // N bytes are floor(N / 255) values of 255 and one of N % 255: a final value under 255 (0 included)
      // is what marks the end of a packet
      lacing.fill(255, count, count + segs - 1);
      ends.fill(-1, count, count + segs - 1);
      lacing[count + segs - 1] = bytes.length % 255;
      ends[count + segs - 1] = granuleAtEnd;
      count += segs;
      body.set(bytes, bodyLen);
      bodyLen += bytes.length;
    }

    // Writes the first n pending lacing values (n <= 255) and their bytes out as one page.
    function takePage(n, flags, granuleOverride) {
      let dataLen = 0;
      let pageGranule = -1;
      for (let i = 0; i < n; i++) {
        dataLen += lacing[i];
        if (lacing[i] < 255) pageGranule = ends[i];
      }
      if (granuleOverride !== undefined) pageGranule = granuleOverride;
      const page = new Uint8Array(27 + n + dataLen);
      page.set(OGGS, 0);
      page[4] = 0; // stream structure version
      page[5] = (continued ? FLAG_CONTINUED : 0) | flags;
      if (pageGranule < 0) {
        page.fill(0xff, 6, 14);
      } else {
        writeU32LE(page, 6, pageGranule >>> 0);
        writeU32LE(page, 10, Math.floor(pageGranule / TWO_32));
      }
      writeU32LE(page, 14, serial);
      writeU32LE(page, 18, sequence);
      page[26] = n;
      page.set(lacing.subarray(0, n), 27);
      page.set(body.subarray(0, dataLen), 27 + n);
      writeU32LE(page, 22, oggCrc(page, 0, page.length)); // over the whole page, CRC field still zero
      sequence++;
      if (n > 0) continued = lacing[n - 1] === 255;
      if (pageGranule >= 0) lastGranule = pageGranule;
      lacing.copyWithin(0, n, count);
      ends.copyWithin(0, n, count);
      count -= n;
      body.copyWithin(0, dataLen, bodyLen);
      bodyLen -= dataLen;
      return page;
    }

    function header() {
      if (stage !== "new") throw new Error("Ogg Opus: header() was already written");
      stage = "open";
      // RFC 7845: OpusHead alone on the first page; OpusTags from the second page, finishing its own page
      append(head, 0);
      const pages = [takePage(count, FLAG_BOS)];
      append(tagsPacket, 0);
      while (count > 255) pages.push(takePage(255, 0));
      pages.push(takePage(count, 0));
      return concatBytes(pages);
    }

    function packet(data, samples48k) {
      if (stage !== "open") {
        throw new Error(
          stage === "new" ? "Ogg Opus: header() comes first" : "Ogg Opus: already finished"
        );
      }
      const bytes = toBytes(data, "Opus packet");
      const samples = wholeNumber(samples48k, "samples48k", 0, 0x7fffffff);
      const segs = Math.floor(bytes.length / 255) + 1;
      const pages = [];
      // A page is closed when the next packet would overfill it, never right after a packet: the latest
      // packet is then always still pending, so finish() has one to put on the end-of-stream page.
      if (count > 0 && (count + segs > 255 || pageSamples + samples > maxPageSamples)) {
        pages.push(takePage(count, 0));
        pageSamples = 0;
      }
      granule += samples;
      append(bytes, granule);
      pageSamples += samples;
      // A packet of more than 255 segments goes out in full pages, each continued on the next
      while (count > 255) pages.push(takePage(255, 0));
      return concatBytes(pages);
    }

    function finish(totalInputSamples) {
      if (stage !== "open") {
        throw new Error(
          stage === "new" ? "Ogg Opus: header() comes first" : "Ogg Opus: already finished"
        );
      }
      stage = "done";
      let end = granule;
      if (totalInputSamples != null) {
        end =
          preSkip + wholeNumber(totalInputSamples, "totalInputSamples", 0, Number.MAX_SAFE_INTEGER);
      }
      // End trimming can only cut into the packets of this last page, and cannot add audio that is not there
      end = Math.min(Math.max(end, lastGranule), granule);
      return takePage(count, FLAG_EOS, end);
    }

    return { header, packet, finish };
  }

  // ---- M4A: MP4 boxes (ISO/IEC 14496-12) around AAC (the 'mp4a' entry and 'esds' of ISO/IEC 14496-14)

  function createBoxWriter(capacity) {
    let buf = new Uint8Array(Math.max(64, capacity));
    let len = 0;
    const open = [];
    function room(n) {
      if (len + n <= buf.length) return;
      let cap = buf.length * 2;
      while (cap < len + n) cap *= 2;
      const next = new Uint8Array(cap);
      next.set(buf.subarray(0, len));
      buf = next;
    }
    const w = {
      u8(v) {
        room(1);
        buf[len++] = v;
      },
      u16(v) {
        room(2);
        buf[len++] = v >>> 8;
        buf[len++] = v;
      },
      u24(v) {
        room(3);
        buf[len++] = v >>> 16;
        buf[len++] = v >>> 8;
        buf[len++] = v;
      },
      u32(v) {
        room(4);
        writeU32BE(buf, len, v);
        len += 4;
      },
      u64(v) {
        w.u32(Math.floor(v / TWO_32));
        w.u32(v >>> 0);
      },
      bytes(p) {
        room(p.length);
        buf.set(p, len);
        len += p.length;
      },
      type(s) {
        for (let i = 0; i < 4; i++) w.u8(s.charCodeAt(i));
      },
      box(type) {
        open.push(len);
        w.u32(0); // size, filled in by end()
        w.type(type);
      },
      fullBox(type, version, flags) {
        w.box(type);
        w.u8(version);
        w.u24(flags);
      },
      end() {
        const start = open.pop();
        writeU32BE(buf, start, len - start);
      },
      done() {
        return buf.slice(0, len);
      }
    };
    return w;
  }

  // An MPEG-4 descriptor: tag, payload size in 7-bit groups (high bit set on all but the last), payload.
  function descriptor(tag, payload) {
    const size = [];
    let n = payload.length;
    do {
      size.unshift(n & 0x7f);
      n >>>= 7;
    } while (n > 0);
    for (let i = 0; i < size.length - 1; i++) size[i] |= 0x80;
    return concatBytes([Uint8Array.from([tag].concat(size)), payload]);
  }

  function grown(arr, need) {
    if (need <= arr.length) return arr;
    const next = new arr.constructor(Math.max(need, arr.length * 2));
    next.set(arr);
    return next;
  }

  const UNITY_MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];

  /**
   * M4A (MP4) for raw AAC access units. Layout: ftyp, mdat (64-bit size, patched at the end), the frames,
   * then moov. options: sampleRate, channels (2), audioSpecificConfig (WebCodecs' decoderConfig
   * .description), bitrate (used only when no frame was written), encoderDelay (priming samples to skip,
   * 0), title and date (written as iTunes-style metadata), baseOffset (testing only: pretends that many
   * bytes precede the frames inside mdat, to exercise 64-bit offsets without a 4 GB file).
   * header() -> ftyp + mdat header; frame(bytes, durationSamples = 1024) -> the same bytes, to append;
   * finish(totalInputSamples) -> { tail: moov, to append; mdatPatch: { offset, bytes } to write over the
   * mdat size placeholder (at mdatSizeOffset) }.
   */
  function createM4aWriter(options) {
    const o = options || {};
    const sampleRate = wholeNumber(o.sampleRate, "sampleRate", 1, 65535); // 'mp4a' stores it as 16.16
    const channels = o.channels == null ? 2 : wholeNumber(o.channels, "channels", 1, 255);
    if (o.audioSpecificConfig == null) throw new TypeError("M4A: audioSpecificConfig is required");
    const asc = toBytes(o.audioSpecificConfig, "audioSpecificConfig").slice();
    if (asc.length < 2) throw new RangeError("M4A: audioSpecificConfig is at least 2 bytes");
    const nominalBitrate = o.bitrate == null ? 0 : wholeNumber(o.bitrate, "bitrate", 0, TWO_32 - 1);
    const encoderDelay =
      o.encoderDelay == null
        ? 0
        : wholeNumber(o.encoderDelay, "encoderDelay", 0, Number.MAX_SAFE_INTEGER);
    const baseOffset =
      o.baseOffset == null
        ? 0
        : wholeNumber(o.baseOffset, "baseOffset", 0, Number.MAX_SAFE_INTEGER);
    const title = o.title == null || o.title === "" ? null : String(o.title);
    const date = o.date == null || o.date === "" ? null : String(o.date);

    const ftypWriter = createBoxWriter(32);
    ftypWriter.box("ftyp");
    ftypWriter.type("M4A ");
    ftypWriter.u32(0); // minor version
    for (const brand of ["M4A ", "isom", "mp42"]) ftypWriter.type(brand);
    ftypWriter.end();
    const ftyp = ftypWriter.done();
    const mdatSizeOffset = ftyp.length + 8;
    const firstFrameOffset = ftyp.length + 16;

    let sizes = new Uint32Array(4096);
    let durations = new Uint32Array(4096);
    let frames = 0;
    let chunkOffsets = new Float64Array(256);
    let chunkFrames = new Uint32Array(256);
    let chunks = 0;
    let chunkSamples = 0;
    let dataBytes = 0;
    let mediaSamples = 0;
    let stage = "new";

    function header() {
      if (stage !== "new") throw new Error("M4A: header() was already written");
      stage = "open";
      const out = new Uint8Array(firstFrameOffset);
      out.set(ftyp, 0);
      writeU32BE(out, ftyp.length, 1); // size 1: the real size is the 64-bit largesize that follows
      out.set(ascii("mdat"), ftyp.length + 4);
      return out; // largesize left as zero until finish()
    }

    function frame(data, durationSamples) {
      if (stage !== "open") {
        throw new Error(stage === "new" ? "M4A: header() comes first" : "M4A: already finished");
      }
      const bytes = toBytes(data, "AAC frame");
      const duration =
        durationSamples == null
          ? 1024
          : wholeNumber(durationSamples, "durationSamples", 1, TWO_32 - 1);
      // About a second of audio per chunk: a short chunk-offset table, and seeks still read little
      if (chunks === 0 || chunkSamples >= sampleRate) {
        chunkOffsets = grown(chunkOffsets, chunks + 1);
        chunkFrames = grown(chunkFrames, chunks + 1);
        chunkOffsets[chunks] = baseOffset + firstFrameOffset + dataBytes;
        chunkFrames[chunks] = 0;
        chunks++;
        chunkSamples = 0;
      }
      chunkFrames[chunks - 1]++;
      chunkSamples += duration;
      sizes = grown(sizes, frames + 1);
      durations = grown(durations, frames + 1);
      sizes[frames] = bytes.length;
      durations[frames] = duration;
      frames++;
      dataBytes += bytes.length;
      mediaSamples += duration;
      return bytes;
    }

    // The most bits in any one second, which is what the esds maxBitrate field means.
    function peakBitrate() {
      let best = 0;
      let sum = 0;
      let j = 0;
      let tj = 0;
      let ti = 0;
      for (let i = 0; i < frames; i++) {
        while (j < frames && tj < ti + sampleRate) {
          sum += sizes[j];
          tj += durations[j];
          j++;
        }
        if (sum > best) best = sum;
        sum -= sizes[i];
        ti += durations[i];
      }
      return best * 8;
    }

    function writeEsds(w) {
      let largest = 0;
      for (let i = 0; i < frames; i++) if (sizes[i] > largest) largest = sizes[i];
      const avgBitrate =
        mediaSamples > 0 ? Math.round((dataBytes * 8 * sampleRate) / mediaSamples) : nominalBitrate;
      const maxBitrate = frames > 0 ? Math.max(peakBitrate(), avgBitrate) : nominalBitrate;
      const config = new Uint8Array(13);
      config[0] = 0x40; // objectTypeIndication: MPEG-4 audio (the AudioSpecificConfig names the profile)
      config[1] = (5 << 2) | 1; // streamType 5 (audio), not upstream, reserved bit set
      config[2] = largest >>> 16; // bufferSizeDB: the largest frame
      config[3] = largest >>> 8;
      config[4] = largest;
      writeU32BE(config, 5, Math.min(maxBitrate, TWO_32 - 1));
      writeU32BE(config, 9, Math.min(avgBitrate, TWO_32 - 1));
      const decoderConfig = descriptor(4, concatBytes([config, descriptor(5, asc)]));
      const slConfig = descriptor(6, Uint8Array.of(2)); // predefined: the MP4 file format's
      w.fullBox("esds", 0, 0);
      w.bytes(descriptor(3, concatBytes([Uint8Array.of(0, 0, 0), decoderConfig, slConfig]))); // ES_ID 0
      w.end();
    }

    function writeMetadata(w) {
      const item = (type, text) => {
        w.box(type);
        w.box("data");
        w.u32(1); // well-known type 1: UTF-8 text
        w.u32(0); // locale
        w.bytes(utf8(text));
        w.end();
        w.end();
      };
      w.box("udta");
      w.fullBox("meta", 0, 0);
      w.fullBox("hdlr", 0, 0);
      w.u32(0);
      w.type("mdir");
      w.type("appl");
      w.u32(0);
      w.u32(0);
      w.u8(0); // empty name
      w.end();
      w.box("ilst");
      if (title) item("\u00a9nam", title);
      if (date) item("\u00a9day", date);
      w.end();
      w.end();
      w.end();
    }

    function buildMoov(total) {
      const w = createBoxWriter(2048 + frames * 4 + chunks * 8);
      const wide = (v) => v > TWO_32 - 1;
      w.box("moov");

      const mvhdV1 = wide(total);
      w.fullBox("mvhd", mvhdV1 ? 1 : 0, 0);
      if (mvhdV1) {
        w.u64(0); // creation and modification times: unknown
        w.u64(0);
        w.u32(sampleRate);
        w.u64(total);
      } else {
        w.u32(0);
        w.u32(0);
        w.u32(sampleRate);
        w.u32(total);
      }
      w.u32(0x00010000); // rate 1.0
      w.u16(0x0100); // volume 1.0
      w.u16(0);
      w.u32(0);
      w.u32(0);
      for (const m of UNITY_MATRIX) w.u32(m);
      for (let i = 0; i < 6; i++) w.u32(0);
      w.u32(2); // next track ID
      w.end();

      w.box("trak");
      const tkhdV1 = wide(total);
      w.fullBox("tkhd", tkhdV1 ? 1 : 0, 7); // enabled, in movie, in preview
      if (tkhdV1) {
        w.u64(0);
        w.u64(0);
        w.u32(1); // track ID
        w.u32(0);
        w.u64(total);
      } else {
        w.u32(0);
        w.u32(0);
        w.u32(1);
        w.u32(0);
        w.u32(total);
      }
      w.u32(0);
      w.u32(0);
      w.u16(0); // layer
      w.u16(0); // alternate group
      w.u16(0x0100); // volume 1.0: an audio track
      w.u16(0);
      for (const m of UNITY_MATRIX) w.u32(m);
      w.u32(0); // width
      w.u32(0); // height
      w.end();

      // One edit: start encoderDelay samples into the media (past the encoder's priming) and play exactly
      // the programme's length, so the encoder's padding at the end is not played either (gapless)
      w.box("edts");
      const elstV1 = wide(total) || encoderDelay > 0x7fffffff;
      w.fullBox("elst", elstV1 ? 1 : 0, 0);
      w.u32(1);
      if (elstV1) {
        w.u64(total);
        w.u64(encoderDelay);
      } else {
        w.u32(total);
        w.u32(encoderDelay);
      }
      w.u16(1); // media rate 1.0
      w.u16(0);
      w.end();
      w.end();

      w.box("mdia");
      const mdhdV1 = wide(mediaSamples);
      w.fullBox("mdhd", mdhdV1 ? 1 : 0, 0);
      if (mdhdV1) {
        w.u64(0);
        w.u64(0);
        w.u32(sampleRate);
        w.u64(mediaSamples);
      } else {
        w.u32(0);
        w.u32(0);
        w.u32(sampleRate);
        w.u32(mediaSamples);
      }
      w.u16(0x55c4); // language "und": three letters, 5 bits each, as offsets from 0x60
      w.u16(0);
      w.end();
      w.fullBox("hdlr", 0, 0);
      w.u32(0);
      w.type("soun");
      w.u32(0);
      w.u32(0);
      w.u32(0);
      w.bytes(utf8("SoundHandler"));
      w.u8(0);
      w.end();

      w.box("minf");
      w.fullBox("smhd", 0, 0);
      w.u16(0); // balance
      w.u16(0);
      w.end();
      w.box("dinf");
      w.fullBox("dref", 0, 0);
      w.u32(1);
      w.fullBox("url ", 0, 1); // flag 1: the media data is in this file
      w.end();
      w.end();
      w.end();

      w.box("stbl");
      w.fullBox("stsd", 0, 0);
      w.u32(1);
      w.box("mp4a");
      w.u32(0); // 6 reserved bytes
      w.u16(0);
      w.u16(1); // data reference index
      w.u32(0);
      w.u32(0);
      w.u16(channels);
      w.u16(16); // sample size
      w.u16(0);
      w.u16(0);
      w.u32(sampleRate * 65536); // 16.16 fixed point
      writeEsds(w);
      w.end();
      w.end();

      // stts: runs of equal durations
      const runs = [];
      for (let i = 0; i < frames; i++) {
        const last = runs[runs.length - 1];
        if (last && last[1] === durations[i]) last[0]++;
        else runs.push([1, durations[i]]);
      }
      w.fullBox("stts", 0, 0);
      w.u32(runs.length);
      for (const [n, d] of runs) {
        w.u32(n);
        w.u32(d);
      }
      w.end();

      // stsc: a new entry only where the frames-per-chunk count changes
      let entries = 0;
      for (let i = 0; i < chunks; i++) {
        if (i === 0 || chunkFrames[i] !== chunkFrames[i - 1]) entries++;
      }
      w.fullBox("stsc", 0, 0);
      w.u32(entries);
      for (let i = 0; i < chunks; i++) {
        if (i > 0 && chunkFrames[i] === chunkFrames[i - 1]) continue;
        w.u32(i + 1); // first chunk, counted from 1
        w.u32(chunkFrames[i]);
        w.u32(1); // sample description index
      }
      w.end();

      let sameSize = frames > 0;
      for (let i = 1; i < frames && sameSize; i++) sameSize = sizes[i] === sizes[0];
      w.fullBox("stsz", 0, 0);
      w.u32(sameSize ? sizes[0] : 0);
      w.u32(frames);
      if (!sameSize) for (let i = 0; i < frames; i++) w.u32(sizes[i]);
      w.end();

      // Offsets only grow, so the last one decides whether 32 bits are enough
      const co64 = chunks > 0 && wide(chunkOffsets[chunks - 1]);
      w.fullBox(co64 ? "co64" : "stco", 0, 0);
      w.u32(chunks);
      for (let i = 0; i < chunks; i++) {
        if (co64) w.u64(chunkOffsets[i]);
        else w.u32(chunkOffsets[i]);
      }
      w.end();

      w.end(); // stbl
      w.end(); // minf
      w.end(); // mdia
      w.end(); // trak
      if (title || date) writeMetadata(w);
      w.end(); // moov
      return w.done();
    }

    function finish(totalInputSamples) {
      if (stage !== "open") {
        throw new Error(stage === "new" ? "M4A: header() comes first" : "M4A: already finished");
      }
      stage = "done";
      // The edit cannot run past the media: clamp an over-long total to what the frames hold
      const playable = Math.max(0, mediaSamples - encoderDelay);
      const total =
        totalInputSamples == null
          ? playable
          : Math.min(
              wholeNumber(totalInputSamples, "totalInputSamples", 0, Number.MAX_SAFE_INTEGER),
              playable
            );
      const tail = buildMoov(total);
      const mdatSize = 16 + baseOffset + dataBytes;
      const patch = new Uint8Array(8);
      writeU32BE(patch, 0, Math.floor(mdatSize / TWO_32));
      writeU32BE(patch, 4, mdatSize >>> 0);
      return { tail, mdatPatch: { offset: mdatSizeOffset, bytes: patch } };
    }

    return { header, frame, finish, mdatSizeOffset };
  }

  // ---- MP3 frames (Layer III headers of MPEG-1, MPEG-2 and MPEG-2.5)

  const MP3_KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const MP3_KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  // By the header's 2-bit version field: 0 MPEG-2.5, 1 reserved, 2 MPEG-2, 3 MPEG-1
  const MP3_RATES = [[11025, 12000, 8000], null, [22050, 24000, 16000], [44100, 48000, 32000]];
  const ID3 = ascii("ID3");

  // The frame announced by the 4 header bytes at p[i], or null when they are not a usable Layer III header.
  function readMp3Header(p, i) {
    const b1 = p[i + 1];
    const b2 = p[i + 2];
    const b3 = p[i + 3];
    if (p[i] !== 0xff || (b1 & 0xe0) !== 0xe0) return null; // 11-bit sync
    const version = (b1 >> 3) & 3;
    if (version === 1 || ((b1 >> 1) & 3) !== 1) return null; // reserved version; not Layer III
    const bitrateIndex = b2 >> 4;
    const rateIndex = (b2 >> 2) & 3;
    // Free format (0), the forbidden bitrate (15), the reserved rate and the reserved emphasis are no sync
    if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3 || (b3 & 3) === 2) return null;
    const mpeg1 = version === 3;
    const bitrateKbps = (mpeg1 ? MP3_KBPS_V1 : MP3_KBPS_V2)[bitrateIndex];
    const sampleRate = MP3_RATES[version][rateIndex];
    const padding = (b2 >> 1) & 1;
    const channelMode = b3 >> 6; // 3 is mono
    return {
      version,
      rateIndex,
      length: Math.floor(((mpeg1 ? 144000 : 72000) * bitrateKbps) / sampleRate) + padding,
      samples: mpeg1 ? 1152 : 576,
      sampleRate,
      bitrateKbps,
      channels: channelMode === 3 ? 1 : 2,
      padding
    };
  }

  const sameStream = (a, b) => a.version === b.version && a.rateIndex === b.rateIndex;

  /**
   * MP3 bytes in, whole frames out: push(bytes) -> frames completed so far, flush() -> the rest (and the
   * splitter starts over). A frame is { bytes (a copy), samples, sampleRate, bitrateKbps, channels, padding
   * (0 or 1) }. ID3v2 tags at the start are skipped. After anything that is not a frame, a header counts
   * only when the next header (right after its frame) agrees on version and sample rate, so stray 0xFF
   * bytes in garbage or tags do not produce frames. A Xing/Info frame is returned like any other.
   */
  function createMp3FrameSplitter() {
    let buf = EMPTY;
    let start = 0;
    let end = 0;
    let skip = 0; // bytes of an ID3v2 tag still to drop
    let atTags = true; // at the head of the stream, where ID3v2 tags may be
    let atStart = true; // nothing but tags so far: a header here is trusted without its successor
    let locked = null; // the previous frame's header while frames follow one another
    let last = null; // the header of the latest frame accepted

    function reset() {
      buf = EMPTY;
      start = end = skip = 0;
      atTags = atStart = true;
      locked = last = null;
    }

    function append(bytes) {
      if (start === end) start = end = 0;
      if (end + bytes.length > buf.length) {
        const live = end - start;
        if (live + bytes.length <= buf.length) {
          buf.copyWithin(0, start, end);
        } else {
          const next = new Uint8Array(Math.max(4096, buf.length * 2, live + bytes.length));
          next.set(buf.subarray(start, end));
          buf = next;
        }
        start = 0;
        end = live;
      }
      buf.set(bytes, end);
      end += bytes.length;
    }

    // -1: wait for more bytes; 0: no ID3v2 tag here; otherwise the tag's whole size.
    function id3Size(avail, final) {
      for (let k = 0; k < Math.min(avail, 3); k++) if (buf[start + k] !== ID3[k]) return 0;
      if (avail < 10) return final ? 0 : -1;
      const p = buf;
      const i = start;
      if (
        p[i + 3] === 0xff ||
        p[i + 4] === 0xff ||
        (p[i + 6] | p[i + 7] | p[i + 8] | p[i + 9]) & 0x80
      ) {
        return 0;
      }
      // The size is "syncsafe" (7 bits per byte) and excludes the 10-byte header and the optional footer
      const size = (p[i + 6] << 21) | (p[i + 7] << 14) | (p[i + 8] << 7) | p[i + 9];
      return 10 + size + (p[i + 5] & 0x10 ? 10 : 0);
    }

    function take(h, out) {
      out.push({
        bytes: buf.slice(start, start + h.length),
        samples: h.samples,
        sampleRate: h.sampleRate,
        bitrateKbps: h.bitrateKbps,
        channels: h.channels,
        padding: h.padding
      });
      start += h.length;
      last = h;
    }

    function run(final) {
      const out = [];
      for (;;) {
        if (skip > 0) {
          const n = Math.min(skip, end - start);
          start += n;
          skip -= n;
          if (skip > 0) break;
        }
        const avail = end - start;
        if (atTags) {
          const tag = id3Size(avail, final);
          if (tag < 0) break;
          if (tag > 0) {
            skip = tag;
            continue;
          }
          atTags = false;
        }
        if (avail < 4) break;
        const h = readMp3Header(buf, start);
        if (locked) {
          if (h && sameStream(h, locked)) {
            if (avail < h.length) break; // the rest of the frame comes with the next push (or never)
            take(h, out);
            locked = h;
            continue;
          }
          locked = null; // the chain broke: garbage until two frames agree again
        }
        if (h) {
          if (atStart) {
            if (avail < h.length) break;
            take(h, out);
            locked = h;
            atStart = false;
            continue;
          }
          if (avail >= h.length + 4) {
            const next = readMp3Header(buf, start + h.length);
            if (next && sameStream(h, next)) {
              take(h, out);
              locked = h;
              continue;
            }
          } else if (!final) {
            break; // wait for the header that would vouch for this one
          } else if (avail === h.length && (!last || sameStream(h, last))) {
            take(h, out); // the very last frame: nothing follows it to check against
            continue;
          }
        }
        atStart = false;
        let i = start + 1;
        while (i < end && buf[i] !== 0xff) i++;
        start = i;
      }
      return out;
    }

    return {
      push(data) {
        append(toBytes(data, "MP3 data"));
        return run(false);
      },
      flush() {
        const out = run(true);
        reset();
        return out;
      }
    };
  }

  return {
    createSha256,
    createOggOpusWriter,
    createM4aWriter,
    createMp3FrameSplitter,
    parseOpusHead,
    crc32Ogg
  };
});
