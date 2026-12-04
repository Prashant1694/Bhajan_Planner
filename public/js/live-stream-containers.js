/**
 * Small binary helpers for the studio, DOM-free:
 *   createSha256()            incremental SHA-256 (FIPS 180-4): the final MP3 (and a recorded stem) is hashed
 *                             in pieces, never read whole into memory
 *   createMp3FrameSplitter()  MP3 bytes -> whole frames: the Publish section decodes a long MP3 a minute
 *                             at a time to draw its waveform
 *   isMp3InfoFrame(bytes)     the Xing / Info / VBRI frame at the head of an MP3 (no audio in it)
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

  const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

  // Typed-array stores keep the low 8 bits, so this needs no masking.
  function writeU32BE(p, o, v) {
    p[o] = v >>> 24;
    p[o + 1] = v >>> 16;
    p[o + 2] = v >>> 8;
    p[o + 3] = v;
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

  const INFO_TAGS = [ascii("Xing"), ascii("Info"), ascii("VBRI")];

  /**
   * True for the frame an encoder writes at the head of an MP3 to describe it (Xing / Info, or Fraunhofer's
   * VBRI): it carries no audio. The tag sits right after the header and the side information (9 to 32 bytes,
   * 2 more with a CRC), so the first 48 bytes are searched.
   */
  function isMp3InfoFrame(bytes) {
    const p = toBytes(bytes, "MP3 frame");
    const end = Math.min(p.length - 4, 48);
    for (let i = 4; i <= end; i++) {
      for (const tag of INFO_TAGS) {
        if (p[i] === tag[0] && p[i + 1] === tag[1] && p[i + 2] === tag[2] && p[i + 3] === tag[3]) return true;
      }
    }
    return false;
  }

  return {
    createSha256,
    createMp3FrameSplitter,
    isMp3InfoFrame
  };
});
