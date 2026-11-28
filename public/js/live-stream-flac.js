/**
 * FLAC in plain JavaScript, for the DAW's lossless master export: Chrome's WebCodecs cannot encode FLAC on
 * this laptop, and the archived master of a session has to be bit-exact.
 *
 *   createEncoder(options)  integer PCM in, FLAC frames out, a block at a time, so a long session goes to disk
 *                           in pieces. headerBytes() is written first with provisional values; finish() hands
 *                           back the final STREAMINFO (and SEEKTABLE) block, the same length, to write over it.
 *   decode(bytes)           a complete decoder: a whole file -> samples, tags, seek points.
 *   createStreamDecoder()   the same, fed in slices of any size (to check a file read back from disk).
 *   createMd5()             the MD5 that STREAMINFO carries (over the interleaved little-endian PCM).
 *
 * The encoder follows libFLAC's "-5" recipe: fixed-size blocks, a stereo decorrelation chosen per frame, fixed
 * or LPC prediction (Tukey(0.5) window, Levinson-Durbin), Rice-coded residuals with a partition search. With
 * verify on, every frame is decoded again and compared with the input before it is handed out.
 *
 * No DOM, no Node built-ins, no dependencies: it runs in a page, in a Web Worker (live-stream-flac-worker.js)
 * and in Node (tests/studioFlac.test.js).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStreamFlac = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const VENDOR = "Bhajan Planner FLAC 1.0";

  const POW2 = new Float64Array(65);
  const INV_POW2 = new Float64Array(65);
  for (let i = 0; i <= 64; i++) {
    POW2[i] = Math.pow(2, i);
    INV_POW2[i] = Math.pow(2, -i);
  }

  // Residuals are kept below 2^30 so that their zig-zag form fits a signed 32-bit integer (as decoders expect).
  const RESIDUAL_LIMIT = 1 << 30;

  // Frame header codes (RFC 9639 section 9.1).
  const RATE_OF_CODE = [0, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000];
  const RATE_CODES = {};
  RATE_OF_CODE.forEach((rate, code) => code && (RATE_CODES[rate] = code));
  const SIZE_CODES = { 8: 1, 12: 2, 16: 4, 20: 5, 24: 6, 32: 7 };
  const SIZE_OF_CODE = [0, 8, 12, -1, 16, 20, 24, 32];

  const INDEPENDENT_MAX = 7; // channel assignment codes 0..7: 1..8 independent channels
  const LEFT_SIDE = 8;
  const RIGHT_SIDE = 9;
  const MID_SIDE = 10;

  // ------------------------------------------------------------------------------------------------ CRCs

  const CRC8 = new Uint8Array(256); // polynomial 0x07, over each frame header
  const CRC16 = new Uint16Array(256); // polynomial 0x8005, over each whole frame
  for (let i = 0; i < 256; i++) {
    let c = i;
    let d = i << 8;
    for (let b = 0; b < 8; b++) {
      c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
      d = d & 0x8000 ? ((d << 1) ^ 0x8005) & 0xffff : (d << 1) & 0xffff;
    }
    CRC8[i] = c;
    CRC16[i] = d;
  }

  function crc8(buf, start, end) {
    let c = 0;
    for (let i = start; i < end; i++) c = CRC8[c ^ buf[i]];
    return c;
  }

  function crc16(buf, start, end) {
    let c = 0;
    for (let i = start; i < end; i++) c = ((c << 8) & 0xffff) ^ CRC16[(c >>> 8) ^ buf[i]];
    return c;
  }

  // ------------------------------------------------------------------------------------------------ bytes

  function asBytes(v) {
    if (v instanceof Uint8Array) return v;
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    if (Object.prototype.toString.call(v) === "[object ArrayBuffer]") return new Uint8Array(v);
    if (Array.isArray(v)) return Uint8Array.from(v);
    throw new TypeError("FLAC: expected a Uint8Array");
  }

  function hex2(b) {
    return (b < 16 ? "0" : "") + b.toString(16);
  }

  function utf8Encode(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        const d = str.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        }
      }
      if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd; // a lone surrogate
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return Uint8Array.from(out);
  }

  function utf8Decode(b, start, end) {
    let s = "";
    let i = start;
    while (i < end) {
      const lead = b[i++];
      let c = 0xfffd;
      let need = 0;
      let min = 0;
      if (lead < 0x80) c = lead;
      else if (lead >= 0xc2 && lead < 0xe0) [c, need, min] = [lead & 0x1f, 1, 0x80];
      else if (lead >= 0xe0 && lead < 0xf0) [c, need, min] = [lead & 0x0f, 2, 0x800];
      else if (lead >= 0xf0 && lead < 0xf5) [c, need, min] = [lead & 0x07, 3, 0x10000];
      if (need) {
        let k = 0;
        while (k < need && i < end && (b[i] & 0xc0) === 0x80) {
          c = (c << 6) | (b[i++] & 0x3f);
          k++;
        }
        if (k < need || c < min || c > 0x10ffff || (c >= 0xd800 && c <= 0xdfff)) c = 0xfffd;
      }
      s += String.fromCodePoint(c);
    }
    return s;
  }

  // ------------------------------------------------------------------------------------------------ MD5

  // RFC 1321, written out in full: it runs over every byte of PCM (17 MB a minute for 24-bit stereo), and V8
  // runs this form several times faster than one with a helper call per step.
  function md5Block(buf, off, h) {
    const x0 = buf[off + 0] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24);
    const x1 = buf[off + 4] | (buf[off + 5] << 8) | (buf[off + 6] << 16) | (buf[off + 7] << 24);
    const x2 = buf[off + 8] | (buf[off + 9] << 8) | (buf[off + 10] << 16) | (buf[off + 11] << 24);
    const x3 = buf[off + 12] | (buf[off + 13] << 8) | (buf[off + 14] << 16) | (buf[off + 15] << 24);
    const x4 = buf[off + 16] | (buf[off + 17] << 8) | (buf[off + 18] << 16) | (buf[off + 19] << 24);
    const x5 = buf[off + 20] | (buf[off + 21] << 8) | (buf[off + 22] << 16) | (buf[off + 23] << 24);
    const x6 = buf[off + 24] | (buf[off + 25] << 8) | (buf[off + 26] << 16) | (buf[off + 27] << 24);
    const x7 = buf[off + 28] | (buf[off + 29] << 8) | (buf[off + 30] << 16) | (buf[off + 31] << 24);
    const x8 = buf[off + 32] | (buf[off + 33] << 8) | (buf[off + 34] << 16) | (buf[off + 35] << 24);
    const x9 = buf[off + 36] | (buf[off + 37] << 8) | (buf[off + 38] << 16) | (buf[off + 39] << 24);
    const x10 = buf[off + 40] | (buf[off + 41] << 8) | (buf[off + 42] << 16) | (buf[off + 43] << 24);
    const x11 = buf[off + 44] | (buf[off + 45] << 8) | (buf[off + 46] << 16) | (buf[off + 47] << 24);
    const x12 = buf[off + 48] | (buf[off + 49] << 8) | (buf[off + 50] << 16) | (buf[off + 51] << 24);
    const x13 = buf[off + 52] | (buf[off + 53] << 8) | (buf[off + 54] << 16) | (buf[off + 55] << 24);
    const x14 = buf[off + 56] | (buf[off + 57] << 8) | (buf[off + 58] << 16) | (buf[off + 59] << 24);
    const x15 = buf[off + 60] | (buf[off + 61] << 8) | (buf[off + 62] << 16) | (buf[off + 63] << 24);
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let t;
    t = (a + ((b & c) | (~b & d)) + x0 + 0xd76aa478) | 0; a = (((t << 7) | (t >>> 25)) + b) | 0;
    t = (d + ((a & b) | (~a & c)) + x1 + 0xe8c7b756) | 0; d = (((t << 12) | (t >>> 20)) + a) | 0;
    t = (c + ((d & a) | (~d & b)) + x2 + 0x242070db) | 0; c = (((t << 17) | (t >>> 15)) + d) | 0;
    t = (b + ((c & d) | (~c & a)) + x3 + 0xc1bdceee) | 0; b = (((t << 22) | (t >>> 10)) + c) | 0;
    t = (a + ((b & c) | (~b & d)) + x4 + 0xf57c0faf) | 0; a = (((t << 7) | (t >>> 25)) + b) | 0;
    t = (d + ((a & b) | (~a & c)) + x5 + 0x4787c62a) | 0; d = (((t << 12) | (t >>> 20)) + a) | 0;
    t = (c + ((d & a) | (~d & b)) + x6 + 0xa8304613) | 0; c = (((t << 17) | (t >>> 15)) + d) | 0;
    t = (b + ((c & d) | (~c & a)) + x7 + 0xfd469501) | 0; b = (((t << 22) | (t >>> 10)) + c) | 0;
    t = (a + ((b & c) | (~b & d)) + x8 + 0x698098d8) | 0; a = (((t << 7) | (t >>> 25)) + b) | 0;
    t = (d + ((a & b) | (~a & c)) + x9 + 0x8b44f7af) | 0; d = (((t << 12) | (t >>> 20)) + a) | 0;
    t = (c + ((d & a) | (~d & b)) + x10 + 0xffff5bb1) | 0; c = (((t << 17) | (t >>> 15)) + d) | 0;
    t = (b + ((c & d) | (~c & a)) + x11 + 0x895cd7be) | 0; b = (((t << 22) | (t >>> 10)) + c) | 0;
    t = (a + ((b & c) | (~b & d)) + x12 + 0x6b901122) | 0; a = (((t << 7) | (t >>> 25)) + b) | 0;
    t = (d + ((a & b) | (~a & c)) + x13 + 0xfd987193) | 0; d = (((t << 12) | (t >>> 20)) + a) | 0;
    t = (c + ((d & a) | (~d & b)) + x14 + 0xa679438e) | 0; c = (((t << 17) | (t >>> 15)) + d) | 0;
    t = (b + ((c & d) | (~c & a)) + x15 + 0x49b40821) | 0; b = (((t << 22) | (t >>> 10)) + c) | 0;
    t = (a + ((b & d) | (c & ~d)) + x1 + 0xf61e2562) | 0; a = (((t << 5) | (t >>> 27)) + b) | 0;
    t = (d + ((a & c) | (b & ~c)) + x6 + 0xc040b340) | 0; d = (((t << 9) | (t >>> 23)) + a) | 0;
    t = (c + ((d & b) | (a & ~b)) + x11 + 0x265e5a51) | 0; c = (((t << 14) | (t >>> 18)) + d) | 0;
    t = (b + ((c & a) | (d & ~a)) + x0 + 0xe9b6c7aa) | 0; b = (((t << 20) | (t >>> 12)) + c) | 0;
    t = (a + ((b & d) | (c & ~d)) + x5 + 0xd62f105d) | 0; a = (((t << 5) | (t >>> 27)) + b) | 0;
    t = (d + ((a & c) | (b & ~c)) + x10 + 0x02441453) | 0; d = (((t << 9) | (t >>> 23)) + a) | 0;
    t = (c + ((d & b) | (a & ~b)) + x15 + 0xd8a1e681) | 0; c = (((t << 14) | (t >>> 18)) + d) | 0;
    t = (b + ((c & a) | (d & ~a)) + x4 + 0xe7d3fbc8) | 0; b = (((t << 20) | (t >>> 12)) + c) | 0;
    t = (a + ((b & d) | (c & ~d)) + x9 + 0x21e1cde6) | 0; a = (((t << 5) | (t >>> 27)) + b) | 0;
    t = (d + ((a & c) | (b & ~c)) + x14 + 0xc33707d6) | 0; d = (((t << 9) | (t >>> 23)) + a) | 0;
    t = (c + ((d & b) | (a & ~b)) + x3 + 0xf4d50d87) | 0; c = (((t << 14) | (t >>> 18)) + d) | 0;
    t = (b + ((c & a) | (d & ~a)) + x8 + 0x455a14ed) | 0; b = (((t << 20) | (t >>> 12)) + c) | 0;
    t = (a + ((b & d) | (c & ~d)) + x13 + 0xa9e3e905) | 0; a = (((t << 5) | (t >>> 27)) + b) | 0;
    t = (d + ((a & c) | (b & ~c)) + x2 + 0xfcefa3f8) | 0; d = (((t << 9) | (t >>> 23)) + a) | 0;
    t = (c + ((d & b) | (a & ~b)) + x7 + 0x676f02d9) | 0; c = (((t << 14) | (t >>> 18)) + d) | 0;
    t = (b + ((c & a) | (d & ~a)) + x12 + 0x8d2a4c8a) | 0; b = (((t << 20) | (t >>> 12)) + c) | 0;
    t = (a + (b ^ c ^ d) + x5 + 0xfffa3942) | 0; a = (((t << 4) | (t >>> 28)) + b) | 0;
    t = (d + (a ^ b ^ c) + x8 + 0x8771f681) | 0; d = (((t << 11) | (t >>> 21)) + a) | 0;
    t = (c + (d ^ a ^ b) + x11 + 0x6d9d6122) | 0; c = (((t << 16) | (t >>> 16)) + d) | 0;
    t = (b + (c ^ d ^ a) + x14 + 0xfde5380c) | 0; b = (((t << 23) | (t >>> 9)) + c) | 0;
    t = (a + (b ^ c ^ d) + x1 + 0xa4beea44) | 0; a = (((t << 4) | (t >>> 28)) + b) | 0;
    t = (d + (a ^ b ^ c) + x4 + 0x4bdecfa9) | 0; d = (((t << 11) | (t >>> 21)) + a) | 0;
    t = (c + (d ^ a ^ b) + x7 + 0xf6bb4b60) | 0; c = (((t << 16) | (t >>> 16)) + d) | 0;
    t = (b + (c ^ d ^ a) + x10 + 0xbebfbc70) | 0; b = (((t << 23) | (t >>> 9)) + c) | 0;
    t = (a + (b ^ c ^ d) + x13 + 0x289b7ec6) | 0; a = (((t << 4) | (t >>> 28)) + b) | 0;
    t = (d + (a ^ b ^ c) + x0 + 0xeaa127fa) | 0; d = (((t << 11) | (t >>> 21)) + a) | 0;
    t = (c + (d ^ a ^ b) + x3 + 0xd4ef3085) | 0; c = (((t << 16) | (t >>> 16)) + d) | 0;
    t = (b + (c ^ d ^ a) + x6 + 0x04881d05) | 0; b = (((t << 23) | (t >>> 9)) + c) | 0;
    t = (a + (b ^ c ^ d) + x9 + 0xd9d4d039) | 0; a = (((t << 4) | (t >>> 28)) + b) | 0;
    t = (d + (a ^ b ^ c) + x12 + 0xe6db99e5) | 0; d = (((t << 11) | (t >>> 21)) + a) | 0;
    t = (c + (d ^ a ^ b) + x15 + 0x1fa27cf8) | 0; c = (((t << 16) | (t >>> 16)) + d) | 0;
    t = (b + (c ^ d ^ a) + x2 + 0xc4ac5665) | 0; b = (((t << 23) | (t >>> 9)) + c) | 0;
    t = (a + (c ^ (b | ~d)) + x0 + 0xf4292244) | 0; a = (((t << 6) | (t >>> 26)) + b) | 0;
    t = (d + (b ^ (a | ~c)) + x7 + 0x432aff97) | 0; d = (((t << 10) | (t >>> 22)) + a) | 0;
    t = (c + (a ^ (d | ~b)) + x14 + 0xab9423a7) | 0; c = (((t << 15) | (t >>> 17)) + d) | 0;
    t = (b + (d ^ (c | ~a)) + x5 + 0xfc93a039) | 0; b = (((t << 21) | (t >>> 11)) + c) | 0;
    t = (a + (c ^ (b | ~d)) + x12 + 0x655b59c3) | 0; a = (((t << 6) | (t >>> 26)) + b) | 0;
    t = (d + (b ^ (a | ~c)) + x3 + 0x8f0ccc92) | 0; d = (((t << 10) | (t >>> 22)) + a) | 0;
    t = (c + (a ^ (d | ~b)) + x10 + 0xffeff47d) | 0; c = (((t << 15) | (t >>> 17)) + d) | 0;
    t = (b + (d ^ (c | ~a)) + x1 + 0x85845dd1) | 0; b = (((t << 21) | (t >>> 11)) + c) | 0;
    t = (a + (c ^ (b | ~d)) + x8 + 0x6fa87e4f) | 0; a = (((t << 6) | (t >>> 26)) + b) | 0;
    t = (d + (b ^ (a | ~c)) + x15 + 0xfe2ce6e0) | 0; d = (((t << 10) | (t >>> 22)) + a) | 0;
    t = (c + (a ^ (d | ~b)) + x6 + 0xa3014314) | 0; c = (((t << 15) | (t >>> 17)) + d) | 0;
    t = (b + (d ^ (c | ~a)) + x13 + 0x4e0811a1) | 0; b = (((t << 21) | (t >>> 11)) + c) | 0;
    t = (a + (c ^ (b | ~d)) + x4 + 0xf7537e82) | 0; a = (((t << 6) | (t >>> 26)) + b) | 0;
    t = (d + (b ^ (a | ~c)) + x11 + 0xbd3af235) | 0; d = (((t << 10) | (t >>> 22)) + a) | 0;
    t = (c + (a ^ (d | ~b)) + x2 + 0x2ad7d2bb) | 0; c = (((t << 15) | (t >>> 17)) + d) | 0;
    t = (b + (d ^ (c | ~a)) + x9 + 0xeb86d391) | 0; b = (((t << 21) | (t >>> 11)) + c) | 0;
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
  }

  /** createMd5() -> { update(Uint8Array), digestHex() }; digestHex() does not end the hash, update() may go on. */
  function createMd5() {
    const state = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
    const tail = new Uint8Array(64);
    let tailLen = 0;
    let length = 0;

    function update(bytes) {
      const data = asBytes(bytes);
      const n = data.length;
      let i = 0;
      length += n;
      if (tailLen > 0) {
        i = Math.min(64 - tailLen, n);
        tail.set(data.subarray(0, i), tailLen);
        tailLen += i;
        if (tailLen < 64) return;
        md5Block(tail, 0, state);
        tailLen = 0;
      }
      for (; i + 64 <= n; i += 64) md5Block(data, i, state);
      if (i < n) {
        tail.set(data.subarray(i), 0);
        tailLen = n - i;
      }
    }

    function digestHex() {
      const h = Int32Array.from(state);
      const padLen = tailLen < 56 ? 64 : 128;
      const pad = new Uint8Array(padLen);
      pad.set(tail.subarray(0, tailLen));
      pad[tailLen] = 0x80;
      const bits = length * 8;
      const lo = bits % 4294967296;
      const hi = Math.floor(bits / 4294967296);
      for (let k = 0; k < 4; k++) {
        pad[padLen - 8 + k] = lo >>> (8 * k);
        pad[padLen - 4 + k] = hi >>> (8 * k);
      }
      md5Block(pad, 0, h);
      if (padLen === 128) md5Block(pad, 64, h);
      let hex = "";
      for (let k = 0; k < 4; k++) for (let j = 0; j < 4; j++) hex += hex2((h[k] >>> (8 * j)) & 0xff);
      return hex;
    }

    return { update, digestHex };
  }

  // The interleaved little-endian PCM bytes the FLAC MD5 is defined over; channel arrays are Int32Arrays.
  function md5Samples(md5, chans, off, n, bytesPerSample, scratch) {
    const channels = chans.length;
    const stride = channels * bytesPerSample;
    for (let c = 0; c < channels; c++) {
      const x = chans[c];
      let p = c * bytesPerSample;
      if (bytesPerSample === 2) {
        for (let i = off; i < off + n; i++, p += stride) {
          const v = x[i];
          scratch[p] = v;
          scratch[p + 1] = v >> 8;
        }
      } else if (bytesPerSample === 3) {
        for (let i = off; i < off + n; i++, p += stride) {
          const v = x[i];
          scratch[p] = v;
          scratch[p + 1] = v >> 8;
          scratch[p + 2] = v >> 16;
        }
      } else {
        for (let i = off; i < off + n; i++, p += stride) {
          const v = x[i];
          for (let b = 0; b < bytesPerSample; b++) scratch[p + b] = v >> (8 * b);
        }
      }
    }
    md5.update(scratch.subarray(0, n * stride));
  }

  // ------------------------------------------------------------------------------------------------ bit writer

  class BitWriter {
    constructor(size) {
      this.buf = new Uint8Array(size);
      this.pos = 0;
      this.acc = 0; // pending bits, right-aligned (fewer than 8 between calls)
      this.bits = 0;
    }

    ensure(bytes) {
      if (this.pos + bytes > this.buf.length) {
        const next = new Uint8Array(Math.max(this.pos + bytes, this.buf.length * 2));
        next.set(this.buf.subarray(0, this.pos));
        this.buf = next;
      }
    }

    /** value < 2^count, count <= 24 */
    write(value, count) {
      const acc = (this.acc << count) | value;
      let bits = this.bits + count;
      while (bits >= 8) {
        bits -= 8;
        this.buf[this.pos++] = acc >>> bits;
      }
      this.acc = acc;
      this.bits = bits;
    }

    /** two's complement in `count` bits, count <= 40 */
    writeSigned(value, count) {
      if (count <= 24) {
        this.write(value & ((1 << count) - 1), count);
      } else {
        const u = value < 0 ? value + POW2[count] : value;
        const hi = Math.floor(u / 65536);
        this.write(hi, count - 16);
        this.write(u - hi * 65536, 16);
      }
    }

    align() {
      if (this.bits > 0) this.write(0, 8 - this.bits);
    }

    /** the bytes written so far (whole bytes only), and start again */
    take() {
      const out = this.buf.slice(0, this.pos);
      this.pos = 0;
      return out;
    }
  }

  // The hot loop of the encoder: Rice codes for res[i..end) with parameter k, the writer's state in locals.
  function writeRice(w, res, i, end, k) {
    const buf = w.buf;
    let pos = w.pos;
    let acc = w.acc;
    let bits = w.bits;
    const mask = (1 << k) - 1;
    const stop = 1 << k;
    for (; i < end; i++) {
      const r = res[i];
      const u = (r << 1) ^ (r >> 31); // zig-zag: 0, -1, 1, -2, ... -> 0, 1, 2, 3, ...
      const q = u >>> k;
      if (q + k < 24) {
        // q zeros, the stop bit and k low bits in one go (the zeros are the leading bits of the count)
        const count = q + k + 1;
        acc = (acc << count) | stop | (u & mask);
        bits += count;
      } else {
        for (let z = q; z > 0; ) {
          const c = z < 16 ? z : 16;
          acc <<= c;
          bits += c;
          z -= c;
          while (bits >= 8) {
            bits -= 8;
            buf[pos++] = acc >>> bits;
          }
        }
        acc = (acc << 1) | 1;
        bits += 1;
        if (k > 16) {
          while (bits >= 8) {
            bits -= 8;
            buf[pos++] = acc >>> bits;
          }
          acc = (acc << (k - 16)) | ((u >>> 16) & ((1 << (k - 16)) - 1));
          bits += k - 16;
          while (bits >= 8) {
            bits -= 8;
            buf[pos++] = acc >>> bits;
          }
          acc = (acc << 16) | (u & 0xffff);
          bits += 16;
        } else {
          acc = (acc << k) | (u & mask);
          bits += k;
        }
      }
      while (bits >= 8) {
        bits -= 8;
        buf[pos++] = acc >>> bits;
      }
    }
    w.pos = pos;
    w.acc = acc;
    w.bits = bits;
  }

  function writeCodedNumber(w, v) {
    if (v < 0x80) {
      w.write(v, 8);
      return;
    }
    const bytes = v < 0x800 ? 2 : v < 0x10000 ? 3 : v < 0x200000 ? 4 : v < 0x4000000 ? 5 : v < 0x80000000 ? 6 : 7;
    const low = 6 * (bytes - 1);
    w.write(((0xff00 >> bytes) & 0xff) | Math.floor(v / POW2[low]), 8);
    for (let i = bytes - 2; i >= 0; i--) w.write(0x80 | (Math.floor(v / POW2[6 * i]) & 0x3f), 8);
  }

  // ------------------------------------------------------------------------------------------------ residual coding

  // Rice bits for n values whose zig-zag forms sum to s, with parameter k: n stop bits, n*k low bits and the
  // unary quotients, sum(u >> k), estimated as if the low bits were uniform (exact for k = 0).
  function riceBits(n, s, k) {
    return n * (k + 0.5) + (s + n * 0.5) * INV_POW2[k];
  }

  function bestRiceParam(n, s, kmax) {
    if (n === 0) return 0;
    // riceBits is smallest at 2^k = ln2 * (mean + 0.5); try the integers either side of it
    const y = Math.LN2 * (s / n + 0.5); // below 2^31, as every value is
    let k = y >= 1 ? 31 - Math.clz32(y) : 0;
    if (k > kmax) k = kmax;
    if (k < kmax && riceBits(n, s, k + 1) < riceBits(n, s, k)) k++;
    return k;
  }

  function bitLength(v) {
    return v === 0 ? 0 : 32 - Math.clz32(v);
  }

  function maxPartitionOrder(n, predictorOrder) {
    let p = 0;
    while (p < 8 && ((n >> (p + 1)) << (p + 1)) === n) p++;
    while (p > 0 && n >> p <= predictorOrder) p--;
    return p;
  }

  function makePlan() {
    return {
      method: 0,
      partOrder: 0,
      params: new Int32Array(256),
      raw: new Int32Array(256), // bits per escaped value, or -1 for a Rice partition
      sums: new Float64Array(256)
    };
  }

  /**
   * Chooses the partition order, a Rice parameter (or an escape) per partition and the parameter width for the
   * residual res[order..n); fills `plan` and returns its size in bits (estimated for Rice partitions).
   */
  function planResidual(res, n, order, plan, work) {
    const top = maxPartitionOrder(n, order);
    const sums = work.sums; // level L, partition p at [(1 << L) + p], like a heap
    const ors = work.ors;
    const parts = 1 << top;
    const size = n >> top;
    let i = order;
    for (let p = 0; p < parts; p++) {
      const end = (p + 1) * size;
      let s = 0;
      let o = 0;
      for (; i < end; i++) {
        const r = res[i];
        const u = (r << 1) ^ (r >> 31);
        s += u;
        o |= u;
      }
      sums[parts + p] = s;
      ors[parts + p] = o;
    }
    for (let level = top - 1; level >= 0; level--) {
      for (let j = 1 << level; j < 2 << level; j++) {
        sums[j] = sums[2 * j] + sums[2 * j + 1];
        ors[j] = ors[2 * j] | ors[2 * j + 1];
      }
    }

    let bestBits = Infinity;
    let bestLevel = 0;
    for (let level = 0; level <= top; level++) {
      const count = 1 << level;
      const psize = n >> level;
      let bits = 6;
      let wide = false;
      for (let p = 0; p < count; p++) {
        const m = p === 0 ? psize - order : psize;
        const s = sums[count + p];
        const k = bestRiceParam(m, s, 30);
        const rice = riceBits(m, s, k);
        const raw = 5 + m * bitLength(ors[count + p]);
        if (raw < rice) {
          bits += raw;
        } else {
          bits += rice;
          if (k > 14) wide = true;
        }
      }
      bits += count * (wide ? 5 : 4);
      if (bits < bestBits) {
        bestBits = bits;
        bestLevel = level;
      }
    }

    const count = 1 << bestLevel;
    const psize = n >> bestLevel;
    let wide = false;
    for (let p = 0; p < count; p++) {
      const m = p === 0 ? psize - order : psize;
      const s = sums[count + p];
      const k = bestRiceParam(m, s, 30);
      const rawBits = bitLength(ors[count + p]);
      if (5 + m * rawBits < riceBits(m, s, k)) {
        plan.raw[p] = rawBits;
        plan.params[p] = 0;
      } else {
        plan.raw[p] = -1;
        plan.params[p] = k;
        if (k > 14) wide = true;
      }
      plan.sums[p] = s;
    }
    plan.method = wide ? 1 : 0;
    plan.partOrder = bestLevel;
    return bestBits;
  }

  function writeResidual(w, res, n, order, plan) {
    const pbits = plan.method === 1 ? 5 : 4;
    const escape = plan.method === 1 ? 31 : 15;
    w.write((plan.method << 4) | plan.partOrder, 6);
    const count = 1 << plan.partOrder;
    const psize = n >> plan.partOrder;
    let i = order;
    for (let p = 0; p < count; p++) {
      const end = (p + 1) * psize;
      const raw = plan.raw[p];
      if (raw >= 0) {
        w.write(escape, pbits);
        w.write(raw, 5);
        if (raw > 0) {
          w.ensure(Math.ceil(((end - i) * raw) / 8) + 8);
          for (; i < end; i++) w.writeSigned(res[i], raw);
        }
      } else {
        const k = plan.params[p];
        w.write(k, pbits);
        // sum(u >> k) <= sum(u) / 2^k, so this is a true bound on the partition's size
        w.ensure(Math.ceil(((end - i) * (k + 1) + plan.sums[p] / POW2[k]) / 8) + 8);
        writeRice(w, res, i, end, k);
      }
      i = end;
    }
  }

  // ------------------------------------------------------------------------------------------------ prediction

  // libFLAC's guess: the fixed order with the smallest sum of |residual| over x[4..n); that sum is left in
  // FIXED_SUM[0].
  const FIXED_SUM = new Float64Array(1);

  function bestFixedOrder(x, n) {
    let e0 = x[3];
    let e1 = x[3] - x[2];
    let e2 = e1 - (x[2] - x[1]);
    let e3 = e2 - (x[2] - 2 * x[1] + x[0]);
    let t0 = 0;
    let t1 = 0;
    let t2 = 0;
    let t3 = 0;
    let t4 = 0;
    for (let i = 4; i < n; i++) {
      const a = x[i];
      const b = a - e0;
      const c = b - e1;
      const d = c - e2;
      const e = d - e3;
      t0 += Math.abs(a);
      t1 += Math.abs(b);
      t2 += Math.abs(c);
      t3 += Math.abs(d);
      t4 += Math.abs(e);
      e0 = a;
      e1 = b;
      e2 = c;
      e3 = d;
    }
    let order = 4;
    if (t0 < Math.min(t1, t2, t3, t4)) order = 0;
    else if (t1 < Math.min(t2, t3, t4)) order = 1;
    else if (t2 < Math.min(t3, t4)) order = 2;
    else if (t3 < t4) order = 3;
    FIXED_SUM[0] = [t0, t1, t2, t3, t4][order];
    return order;
  }

  function fixedResidual(x, n, order, res) {
    if (order === 0) {
      for (let i = 0; i < n; i++) res[i] = x[i];
    } else if (order === 1) {
      for (let i = 1; i < n; i++) res[i] = x[i] - x[i - 1];
    } else if (order === 2) {
      for (let i = 2; i < n; i++) res[i] = x[i] - 2 * x[i - 1] + x[i - 2];
    } else if (order === 3) {
      for (let i = 3; i < n; i++) res[i] = x[i] - 3 * (x[i - 1] - x[i - 2]) - x[i - 3];
    } else {
      for (let i = 4; i < n; i++) res[i] = x[i] - 4 * (x[i - 1] + x[i - 3]) + 6 * x[i - 2] + x[i - 4];
    }
  }

  function tukeyWindow(n, p) {
    const w = new Float64Array(n).fill(1);
    const np = Math.floor((p / 2) * n) - 1; // as libFLAC: a Hann taper over each end
    if (np > 0) {
      for (let i = 0; i <= np; i++) {
        w[i] = 0.5 - 0.5 * Math.cos((Math.PI * i) / np);
        w[n - np - 1 + i] = 0.5 - 0.5 * Math.cos((Math.PI * (i + np)) / np);
      }
    }
    return w;
  }

  // out[lag] = sum of wx[i] * wx[i - lag] for lag 0..maxLag, four lags per pass over the block (out needs
  // room for maxLag + 4 values).
  function autocorrelation(wx, n, maxLag, out) {
    for (let lag = 0; lag <= maxLag; lag += 4) {
      let s0 = 0;
      let s1 = 0;
      let s2 = 0;
      let s3 = 0;
      for (let i = lag + 3; i < n; i++) {
        const v = wx[i];
        s0 += v * wx[i - lag];
        s1 += v * wx[i - lag - 1];
        s2 += v * wx[i - lag - 2];
        s3 += v * wx[i - lag - 3];
      }
      // the first products of the shorter lags
      const head = Math.min(lag + 3, n);
      for (let i = lag; i < head; i++) s0 += wx[i] * wx[i - lag];
      for (let i = lag + 1; i < head; i++) s1 += wx[i] * wx[i - lag - 1];
      for (let i = lag + 2; i < head; i++) s2 += wx[i] * wx[i - lag - 2];
      out[lag] = s0;
      out[lag + 1] = s1;
      out[lag + 2] = s2;
      out[lag + 3] = s3;
    }
  }

  // Levinson-Durbin: predictor coefficients for every order 1..maxOrder (order k at lp[(k-1)*32 ..]) and the
  // prediction error of each; returns the highest order computed (it stops early when the error reaches 0).
  function levinson(autoc, maxOrder, lp, err, a) {
    let e = autoc[0];
    for (let i = 0; i < maxOrder; i++) {
      let r = -autoc[i + 1];
      for (let j = 0; j < i; j++) r -= a[j] * autoc[i - j];
      r /= e;
      a[i] = r;
      for (let j = 0; j < i >> 1; j++) {
        const t = a[j];
        a[j] += r * a[i - 1 - j];
        a[i - 1 - j] += r * t;
      }
      if (i & 1) a[i >> 1] += a[i >> 1] * r;
      e *= 1 - r * r;
      for (let j = 0; j <= i; j++) lp[i * 32 + j] = -a[j];
      err[i] = e;
      if (!(e > 0)) return i + 1;
    }
    return maxOrder;
  }

  // libFLAC's order guess: expected residual bits from each order's error, plus the order's own overhead.
  function bestLpcOrder(err, maxOrder, n, bitsPerOrder) {
    const scale = 0.5 / n;
    let best = 1;
    let bestBits = Infinity;
    for (let order = 1; order <= maxOrder; order++) {
      const e = err[order - 1];
      let b = e > 0 ? 0.5 * Math.log2(scale * e) : e < 0 ? 1e32 : 0;
      if (b < 0) b = 0;
      const bits = b * (n - order) + order * bitsPerOrder;
      if (bits < bestBits) {
        bestBits = bits;
        best = order;
      }
    }
    return best;
  }

  // Quantizes to `precision`-bit signed coefficients (carrying each rounding error into the next coefficient,
  // as libFLAC does); returns the shift (0..15), or -1 when the coefficients cannot be represented.
  function quantizeLpc(lp, off, order, precision, q) {
    const p = precision - 1;
    const qmax = (1 << p) - 1;
    const qmin = -(1 << p);
    let cmax = 0;
    for (let j = 0; j < order; j++) cmax = Math.max(cmax, Math.abs(lp[off + j]));
    if (!(cmax > 0) || !isFinite(cmax)) return -1;
    let log2c = Math.floor(Math.log2(cmax));
    if (Math.pow(2, log2c) > cmax) log2c--;
    else if (Math.pow(2, log2c + 1) <= cmax) log2c++;
    let shift = p - log2c - 1;
    if (shift > 15) shift = 15;
    if (shift < -16) return -1;
    // a negative shift cannot be coded, so the coefficients are scaled down instead and the shift is 0
    const scale = Math.pow(2, shift);
    let carry = 0;
    for (let j = 0; j < order; j++) {
      carry += lp[off + j] * scale;
      let v = Math.round(carry);
      if (v > qmax) v = qmax;
      else if (v < qmin) v = qmin;
      carry -= v;
      q[j] = v;
    }
    return shift < 0 ? 0 : shift;
  }

  // Exact integer residual of the quantized predictor (sums go past 2^31, so they are plain Numbers, exact
  // below 2^53); false when a residual would not fit. Orders up to 8 (the default limit) run as one 8-tap
  // expression with the unused taps zero, which V8 runs far faster than the inner loop.
  function lpcResidual(x, n, q, order, shift, res) {
    const inv = INV_POW2[shift];
    let i = order;
    if (order <= 8) {
      const [q0, q1, q2, q3, q4, q5, q6, q7] = taps8(q, order);
      for (i = Math.max(order, 8); i < n; i++) {
        const s =
          q0 * x[i - 1] + q1 * x[i - 2] + q2 * x[i - 3] + q3 * x[i - 4] +
          q4 * x[i - 5] + q5 * x[i - 6] + q6 * x[i - 7] + q7 * x[i - 8];
        const r = x[i] - Math.floor(s * inv);
        if (r >= RESIDUAL_LIMIT || r <= -RESIDUAL_LIMIT) return false;
        res[i] = r;
      }
      i = order; // the samples before the eighth, which have fewer than 8 before them
      n = Math.min(n, 8);
    }
    for (; i < n; i++) {
      let s = 0;
      for (let j = 0; j < order; j++) s += q[j] * x[i - 1 - j];
      const r = x[i] - Math.floor(s * inv);
      if (r >= RESIDUAL_LIMIT || r <= -RESIDUAL_LIMIT) return false;
      res[i] = r;
    }
    return true;
  }

  const TAPS = new Float64Array(8);

  function taps8(q, order) {
    for (let j = 0; j < 8; j++) TAPS[j] = j < order ? q[j] : 0;
    return TAPS;
  }

  function qlpPrecision(bps, blockSize) {
    if (bps < 16) return Math.max(5, 2 + (bps >> 1));
    if (bps === 16) {
      const steps = [192, 384, 576, 1152, 2304, 4608];
      for (let i = 0; i < steps.length; i++) if (blockSize <= steps[i]) return 7 + i;
      return 13;
    }
    return blockSize <= 384 ? 13 : blockSize <= 1152 ? 14 : 15;
  }

  // The stereo candidates: mid = floor((L + R) / 2), side = L - R (one bit wider than the input).
  function fillMidSide(L, R, n, M, S) {
    for (let i = 0; i < n; i++) {
      const l = L[i];
      const r = R[i];
      M[i] = (l + r) >> 1;
      S[i] = l - r;
    }
  }

  function blockSizeCode(n) {
    if (n === 192) return 1;
    if (n === 576 || n === 1152 || n === 2304 || n === 4608) return 2 + Math.log2(n / 576);
    if (n >= 256 && n <= 32768 && (n & (n - 1)) === 0) return Math.log2(n);
    return n <= 256 ? 6 : 7;
  }

  function sampleRateCode(rate) {
    if (RATE_CODES[rate]) return RATE_CODES[rate];
    if (rate % 1000 === 0 && rate <= 255000) return 12;
    if (rate <= 65535) return 13;
    if (rate % 10 === 0 && rate <= 655350) return 14;
    return 0; // only STREAMINFO can carry it
  }

  function checkInt(v, lo, hi, name) {
    const n = Number(v);
    if (v == null || !Number.isInteger(n) || n < lo || n > hi) {
      throw new RangeError(`FLAC encoder: ${name} must be an integer from ${lo} to ${hi} (got ${v})`);
    }
    return n;
  }

  function tagEntries(tags) {
    const out = [];
    if (tags == null) return out;
    if (typeof tags !== "object") throw new TypeError("FLAC encoder: tags must be an object");
    for (const key of Object.keys(tags)) {
      if (!/^[\x20-\x3c\x3e-\x7d]+$/.test(key)) {
        throw new RangeError("FLAC encoder: invalid tag name " + JSON.stringify(key));
      }
      const values = Array.isArray(tags[key]) ? tags[key] : [tags[key]];
      for (const v of values) if (v != null) out.push(utf8Encode(key.toUpperCase() + "=" + String(v)));
    }
    return out;
  }

  function putU32BE(b, o, v) {
    b[o] = v >>> 24;
    b[o + 1] = v >>> 16;
    b[o + 2] = v >>> 8;
    b[o + 3] = v;
  }

  function putU64BE(b, o, v) {
    putU32BE(b, o, Math.floor(v / 4294967296));
    putU32BE(b, o + 4, v % 4294967296);
  }

  function putU32LE(b, o, v) {
    b[o] = v;
    b[o + 1] = v >>> 8;
    b[o + 2] = v >>> 16;
    b[o + 3] = v >>> 24;
  }

  // ------------------------------------------------------------------------------------------------ encoder

  /**
   * options: sampleRate, channels (1..8), bitsPerSample (4..24), totalSamples (per channel, 0 = unknown),
   *   blockSize (4096), maxLpcOrder (8; 0 = fixed predictors only), verify (true), tags ({ KEY: value or
   *   [values] }), seekPoints (0).
   * Returns { headerBytes(), streamInfoOffset, seekTableOffset, push(channelArrays) -> Uint8Array,
   *   finish() -> { bytes, streamInfoBlock, seekTableBlock, md5Hex, totalSamples, frames, audioBytes } }.
   */
  function createEncoder(options) {
    const o = options || {};
    const sampleRate = checkInt(o.sampleRate, 1, 1048575, "sampleRate");
    const channels = checkInt(o.channels, 1, 8, "channels");
    const bps = checkInt(o.bitsPerSample, 4, 24, "bitsPerSample");
    const totalHint = o.totalSamples == null ? 0 : checkInt(o.totalSamples, 0, POW2[36] - 1, "totalSamples");
    const blockSize = o.blockSize == null ? 4096 : checkInt(o.blockSize, 16, 65535, "blockSize");
    const maxLpcOrder = o.maxLpcOrder == null ? 8 : checkInt(o.maxLpcOrder, 0, 32, "maxLpcOrder");
    const seekPoints = o.seekPoints == null ? 0 : checkInt(o.seekPoints, 0, 932067, "seekPoints");
    const verify = o.verify !== false;
    const comments = tagEntries(o.tags);

    const srCode = sampleRateCode(sampleRate);
    const ssCode = SIZE_CODES[bps] || 0;
    const bytesPerSample = (bps + 7) >> 3;
    const basePrecision = qlpPrecision(bps, blockSize);
    const lo = -Math.pow(2, bps - 1);
    const hi = Math.pow(2, bps - 1) - 1;

    const w = new BitWriter(channels * blockSize * 4 + 1024);
    const blocks = [];
    for (let c = 0; c < channels; c++) blocks.push(new Int32Array(blockSize));
    const mid = new Int32Array(channels === 2 ? blockSize : 0);
    const side = new Int32Array(channels === 2 ? blockSize : 0);
    // One analysed subframe per candidate channel (stereo: left, right, mid, side), so the winners can be
    // written without being worked out again.
    const slots = [];
    for (let c = 0; c < (channels === 2 ? 4 : channels); c++) {
      slots.push({
        x: null,
        n: 0,
        sbps: 0,
        wasted: 0,
        kind: 0, // the subframe type code: 0 CONSTANT, 1 VERBATIM, 8 FIXED, 32 LPC
        bits: 0,
        fixedOrder: 0,
        lpcOrder: 0,
        precision: 0,
        shift: 0,
        shifted: new Int32Array(blockSize),
        resFixed: new Int32Array(blockSize),
        resLpc: new Int32Array(blockSize),
        planFixed: makePlan(),
        planLpc: makePlan(),
        qcoef: new Int32Array(32)
      });
    }
    const work = { sums: new Float64Array(512), ors: new Int32Array(512) };
    const wx = new Float64Array(blockSize);
    const autoc = new Float64Array(36);
    const lpCoefs = new Float64Array(32 * 32);
    const lpErr = new Float64Array(32);
    const levTmp = new Float64Array(32);
    const md5 = createMd5();
    const md5Scratch = new Uint8Array(blockSize * channels * bytesPerSample);
    let mainWindow = null;
    let otherWindow = null;

    const vctx = verify ? createFrameContext({ sampleRate, channels, bitsPerSample: bps }) : null;
    const vout = [];
    if (verify) for (let c = 0; c < channels; c++) vout.push(new Int32Array(blockSize));

    let fill = 0;
    let frameIndex = 0;
    let samplesDone = 0;
    let audioBytes = 0;
    let minFrame = 0;
    let maxFrame = 0;
    let frameOffsets = new Float64Array(seekPoints > 0 ? 1024 : 0);
    let finished = false;

    function windowFor(n) {
      if (n === blockSize) return mainWindow || (mainWindow = tukeyWindow(n, 0.5));
      if (!otherWindow || otherWindow.length !== n) otherWindow = tukeyWindow(n, 0.5);
      return otherWindow;
    }

    // The LPC candidate for slot s: its size in bits (Infinity when there is none), the rest left in s.
    function lpcCandidate(s, x, n, sbps) {
      const maxOrder = Math.min(maxLpcOrder, n - 1);
      const win = windowFor(n);
      for (let i = 0; i < n; i++) wx[i] = x[i] * win[i];
      autocorrelation(wx, n, maxOrder, autoc);
      if (!(autoc[0] > 0)) return Infinity;
      const usable = levinson(autoc, maxOrder, lpCoefs, lpErr, levTmp);
      let precision = basePrecision;
      const order = bestLpcOrder(lpErr, usable, n, sbps + precision);
      // as libFLAC: keep a 16-bit stream decodable with 32-bit sums
      if (sbps <= 17) precision = Math.min(precision, 32 - sbps - (31 - Math.clz32(order)));
      const shift = quantizeLpc(lpCoefs, (order - 1) * 32, order, precision, s.qcoef);
      if (shift < 0) return Infinity;
      if (!lpcResidual(x, n, s.qcoef, order, shift, s.resLpc)) return Infinity;
      s.lpcOrder = order;
      s.precision = precision;
      s.shift = shift;
      return order * sbps + 9 + order * precision + planResidual(s.resLpc, n, order, s.planLpc, work);
    }

    // Picks the smallest subframe for x (sbps bits per sample) into slot s; returns its size in bits.
    function analyzeSubframe(s, x, n, sbps) {
      const x0 = x[0];
      let orBits = 0;
      let diff = 0;
      for (let i = 0; i < n; i++) {
        const v = x[i];
        orBits |= v;
        diff |= v ^ x0;
      }
      s.n = n;
      s.wasted = 0;
      if (diff === 0) {
        s.x = x;
        s.sbps = sbps;
        s.kind = 0;
        s.bits = 8 + sbps;
        return s.bits;
      }
      // "wasted bits": low bits that are zero in every sample are taken out and stated once
      if ((orBits & 1) === 0) {
        s.wasted = 31 - Math.clz32(orBits & -orBits);
        const shifted = s.shifted;
        for (let i = 0; i < n; i++) shifted[i] = x[i] >> s.wasted;
        x = shifted;
        sbps -= s.wasted;
      }
      s.x = x;
      s.sbps = sbps;
      s.kind = 1;
      let best = n * sbps;
      if (n > 4) {
        if (maxLpcOrder > 0) {
          const lpcBits = lpcCandidate(s, x, n, sbps);
          if (lpcBits < best) {
            best = lpcBits;
            s.kind = 32;
          }
        }
        const order = bestFixedOrder(x, n);
        // A one-parameter Rice estimate from the |residual| sum; the fixed predictor is only worked out in
        // full when that is not clearly worse than what LPC already gives.
        const m = n - 4;
        const guess = order * sbps + riceBits(m, 2 * FIXED_SUM[0], bestRiceParam(m, 2 * FIXED_SUM[0], 30)) * (n / m);
        if (s.kind !== 32 || guess < best * 1.1) {
          fixedResidual(x, n, order, s.resFixed);
          const bits = order * sbps + planResidual(s.resFixed, n, order, s.planFixed, work);
          if (bits < best) {
            best = bits;
            s.kind = 8;
            s.fixedOrder = order;
          }
        }
      }
      s.bits = 8 + s.wasted + best;
      return s.bits;
    }

    function writeSubframe(s) {
      const x = s.x;
      const n = s.n;
      const sbps = s.sbps;
      if (s.kind === 0) {
        w.write(0, 8);
        w.writeSigned(x[0], sbps);
        return;
      }
      const order = s.kind === 8 ? s.fixedOrder : s.kind === 32 ? s.lpcOrder : 0;
      const type = s.kind === 1 ? 1 : s.kind === 8 ? 8 + order : 32 + order - 1;
      w.write((type << 1) | (s.wasted > 0 ? 1 : 0), 8);
      if (s.wasted > 0) w.write(1, s.wasted); // wasted - 1 zeros, then a one
      if (s.kind === 1) {
        for (let i = 0; i < n; i++) w.writeSigned(x[i], sbps);
        return;
      }
      for (let i = 0; i < order; i++) w.writeSigned(x[i], sbps);
      if (s.kind === 8) {
        writeResidual(w, s.resFixed, n, order, s.planFixed);
      } else {
        w.write(s.precision - 1, 4);
        w.write(s.shift, 5);
        for (let j = 0; j < order; j++) w.writeSigned(s.qcoef[j], s.precision);
        writeResidual(w, s.resLpc, n, order, s.planLpc);
      }
    }

    function encodeFrame(n) {
      // room for the worst frame: a chosen subframe is never much bigger than VERBATIM
      w.ensure(64 + channels * (4 * n + 512));
      const start = w.pos;
      let assignment = channels - 1;
      let chosen = slots;
      if (channels === 2) {
        // as libFLAC -5: all four candidates are worked out and the smallest pair is kept
        fillMidSide(blocks[0], blocks[1], n, mid, side);
        const bl = analyzeSubframe(slots[0], blocks[0], n, bps);
        const br = analyzeSubframe(slots[1], blocks[1], n, bps);
        const bm = analyzeSubframe(slots[2], mid, n, bps);
        const bs = analyzeSubframe(slots[3], side, n, bps + 1);
        let bits = bl + br;
        chosen = [slots[0], slots[1]];
        if (bl + bs < bits) [assignment, bits, chosen] = [LEFT_SIDE, bl + bs, [slots[0], slots[3]]];
        if (bs + br < bits) [assignment, bits, chosen] = [RIGHT_SIDE, bs + br, [slots[3], slots[1]]];
        if (bm + bs < bits) [assignment, chosen] = [MID_SIDE, [slots[2], slots[3]]];
      } else {
        for (let c = 0; c < channels; c++) analyzeSubframe(slots[c], blocks[c], n, bps);
      }

      const bsCode = blockSizeCode(n);
      w.write(0xfff8, 16); // sync code, fixed block size
      w.write((bsCode << 4) | srCode, 8);
      w.write((assignment << 4) | (ssCode << 1), 8);
      writeCodedNumber(w, frameIndex);
      if (bsCode === 6) w.write(n - 1, 8);
      else if (bsCode === 7) w.write(n - 1, 16);
      if (srCode === 12) w.write(sampleRate / 1000, 8);
      else if (srCode === 13) w.write(sampleRate, 16);
      else if (srCode === 14) w.write(sampleRate / 10, 16);
      w.write(crc8(w.buf, start, w.pos), 8);
      for (const s of chosen) writeSubframe(s);
      w.align();
      w.write(crc16(w.buf, start, w.pos), 16);
      const size = w.pos - start;

      if (verify) verifyFrame(start, w.pos, n);
      md5Samples(md5, blocks, 0, n, bytesPerSample, md5Scratch);

      if (seekPoints > 0) {
        if (frameIndex >= frameOffsets.length) {
          const next = new Float64Array(frameOffsets.length * 2);
          next.set(frameOffsets);
          frameOffsets = next;
        }
        frameOffsets[frameIndex] = audioBytes;
      }
      minFrame = frameIndex === 0 ? size : Math.min(minFrame, size);
      maxFrame = Math.max(maxFrame, size);
      audioBytes += size;
      samplesDone += n;
      frameIndex++;
    }

    function verifyFrame(start, end, n) {
      let f;
      try {
        f = decodeFrame(vctx, w.buf, start, end);
      } catch (err) {
        throw new Error(`FLAC encoder: verify failed, frame ${frameIndex} does not decode (${err.message})`);
      }
      if (f.bytes !== end - start || f.blockSize !== n || f.number !== frameIndex) {
        throw new Error(`FLAC encoder: verify failed, frame ${frameIndex} decodes with the wrong size or number`);
      }
      emitFrame(vctx, f.assignment, n, vout, 0);
      for (let c = 0; c < channels; c++) {
        const a = blocks[c];
        const b = vout[c];
        for (let i = 0; i < n; i++) {
          if (a[i] !== b[i]) {
            throw new Error(
              `FLAC encoder: verify failed at frame ${frameIndex}, channel ${c}, sample ${i}: ${b[i]} != ${a[i]}`
            );
          }
        }
      }
    }

    function streamInfo(minFrameSize, maxFrameSize, total, md5Hex) {
      const b = new Uint8Array(38);
      b[3] = 34; // block type 0 (STREAMINFO), not the last block, 34 bytes
      b[4] = b[6] = blockSize >> 8;
      b[5] = b[7] = blockSize & 0xff;
      b[8] = minFrameSize >> 16;
      b[9] = minFrameSize >> 8;
      b[10] = minFrameSize;
      b[11] = maxFrameSize >> 16;
      b[12] = maxFrameSize >> 8;
      b[13] = maxFrameSize;
      b[14] = sampleRate >> 12;
      b[15] = sampleRate >> 4;
      b[16] = ((sampleRate & 15) << 4) | ((channels - 1) << 1) | ((bps - 1) >> 4);
      b[17] = (((bps - 1) & 15) << 4) | Math.floor(total / 4294967296);
      putU32BE(b, 18, total % 4294967296);
      for (let i = 0; i < 16 && md5Hex; i++) b[22 + i] = parseInt(md5Hex.substr(2 * i, 2), 16);
      return b;
    }

    function seekTable(points) {
      const b = new Uint8Array(4 + 18 * seekPoints);
      const len = 18 * seekPoints;
      b[0] = 3;
      b[1] = len >> 16;
      b[2] = len >> 8;
      b[3] = len;
      for (let i = 0; i < seekPoints; i++) {
        const p = 4 + 18 * i;
        if (i < points.length) {
          putU64BE(b, p, points[i][0]);
          putU64BE(b, p + 8, points[i][1]);
          b[p + 16] = points[i][2] >> 8;
          b[p + 17] = points[i][2];
        } else {
          b.fill(0xff, p, p + 8); // a placeholder point
        }
      }
      return b;
    }

    function vorbisComment() {
      const vendor = utf8Encode(VENDOR);
      let len = 8 + vendor.length;
      for (const c of comments) len += 4 + c.length;
      if (len > 0xffffff) throw new RangeError("FLAC encoder: the tags are too long");
      const b = new Uint8Array(4 + len);
      b[0] = 0x84; // the last metadata block, type 4 (VORBIS_COMMENT)
      b[1] = len >> 16;
      b[2] = len >> 8;
      b[3] = len;
      let p = 4;
      putU32LE(b, p, vendor.length);
      b.set(vendor, p + 4);
      p += 4 + vendor.length;
      putU32LE(b, p, comments.length);
      p += 4;
      for (const c of comments) {
        putU32LE(b, p, c.length);
        b.set(c, p + 4);
        p += 4 + c.length;
      }
      return b;
    }

    function headerBytes() {
      const parts = [Uint8Array.of(0x66, 0x4c, 0x61, 0x43), streamInfo(0, 0, totalHint, null)];
      if (seekPoints > 0) parts.push(seekTable([]));
      parts.push(vorbisComment());
      const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.length;
      }
      return out;
    }

    function push(channelArrays) {
      if (finished) throw new Error("FLAC encoder: push() after finish()");
      if (!channelArrays || channelArrays.length !== channels) {
        throw new TypeError(`FLAC encoder: push() needs an array of ${channels} channel arrays`);
      }
      const len = channelArrays[0].length;
      for (let c = 1; c < channels; c++) {
        if (channelArrays[c].length !== len) throw new RangeError("FLAC encoder: channel arrays differ in length");
      }
      let off = 0;
      while (off < len) {
        const take = Math.min(blockSize - fill, len - off);
        for (let c = 0; c < channels; c++) {
          const src = channelArrays[c];
          const dst = blocks[c];
          for (let i = 0; i < take; i++) {
            const v = src[off + i];
            if (v !== (v | 0) || v < lo || v > hi) {
              throw new RangeError(`FLAC encoder: sample ${v} is not a ${bps}-bit integer (${lo}..${hi})`);
            }
            dst[fill + i] = v;
          }
        }
        fill += take;
        off += take;
        if (fill === blockSize) {
          encodeFrame(blockSize);
          fill = 0;
        }
      }
      return w.take();
    }

    function finish() {
      if (finished) throw new Error("FLAC encoder: finish() was already called");
      if (fill > 0) encodeFrame(fill);
      fill = 0;
      finished = true;
      const bytes = w.take();
      const md5Hex = md5.digestHex();
      let seekTableBlock = null;
      if (seekPoints > 0) {
        // spread over the samples actually encoded; each point names the frame holding its sample
        const points = [];
        let last = -1;
        for (let i = 0; i < seekPoints && frameIndex > 0; i++) {
          const f = Math.min(frameIndex - 1, Math.floor(Math.floor((i * samplesDone) / seekPoints) / blockSize));
          if (f === last) continue;
          last = f;
          const frameSamples = f === frameIndex - 1 ? samplesDone - f * blockSize : blockSize;
          points.push([f * blockSize, frameOffsets[f], frameSamples]);
        }
        seekTableBlock = seekTable(points);
      }
      return {
        bytes,
        streamInfoBlock: streamInfo(minFrame, maxFrame, samplesDone < POW2[36] ? samplesDone : 0, md5Hex),
        seekTableBlock,
        md5Hex,
        totalSamples: samplesDone,
        frames: frameIndex,
        audioBytes
      };
    }

    return {
      headerBytes,
      streamInfoOffset: 4,
      seekTableOffset: seekPoints > 0 ? 42 : -1,
      push,
      finish
    };
  }

  // ------------------------------------------------------------------------------------------------ bit reader

  // Thrown (and caught inside this module) when a frame runs past the end of the bytes given.
  const NEED_MORE = new Error("FLAC: the data ends inside a frame");

  class BitReader {
    constructor() {
      this.buf = null;
      this.pos = 0; // next byte to load
      this.end = 0;
      this.cache = 0; // unread bits, right-aligned (at most 31)
      this.bits = 0;
    }

    reset(buf, pos, end) {
      this.buf = buf;
      this.pos = pos;
      this.end = end;
      this.cache = 0;
      this.bits = 0;
    }

    /** n <= 24 */
    read(n) {
      while (this.bits < n) {
        if (this.pos >= this.end) throw NEED_MORE;
        this.cache = (this.cache << 8) | this.buf[this.pos++];
        this.bits += 8;
      }
      this.bits -= n;
      return (this.cache >>> this.bits) & ((1 << n) - 1);
    }

    /** unsigned, n <= 48 */
    readLong(n) {
      if (n <= 24) return this.read(n);
      const high = this.read(n - 24);
      return high * 16777216 + this.read(24);
    }

    /** two's complement, n <= 48 */
    readSigned(n) {
      if (n === 0) return 0;
      if (n <= 24) {
        const v = this.read(n);
        return (v << (32 - n)) >> (32 - n);
      }
      const u = this.readLong(n);
      return u >= POW2[n - 1] ? u - POW2[n] : u;
    }

    readUnary() {
      let count = 0;
      for (;;) {
        const v = this.cache & ((1 << this.bits) - 1);
        if (v !== 0) {
          const zeros = Math.clz32(v) - 32 + this.bits;
          this.bits -= zeros + 1;
          return count + zeros;
        }
        count += this.bits;
        if (this.pos >= this.end) throw NEED_MORE;
        this.cache = this.buf[this.pos++];
        this.bits = 8;
      }
    }

    alignByte() {
      this.bits -= this.bits & 7;
    }

    /** the next unread byte (when aligned) */
    bytePos() {
      return this.pos - (this.bits >> 3);
    }
  }

  // The hot loop of the decoder: Rice-coded residuals into out[i..end), the reader's state in locals.
  function readRice(br, out, i, end, k) {
    if (k > 24) {
      for (; i < end; i++) {
        const q = br.readUnary();
        const u = q * POW2[k] + br.readLong(k);
        out[i] = u & 1 ? -(u + 1) / 2 : u / 2;
      }
      return;
    }
    const buf = br.buf;
    const lim = br.end;
    let pos = br.pos;
    let cache = br.cache;
    let bits = br.bits;
    const mask = (1 << k) - 1;
    const scale = 1 << k;
    for (; i < end; i++) {
      let q = 0;
      let v = cache & ((1 << bits) - 1);
      while (v === 0) {
        q += bits;
        if (pos >= lim) throw NEED_MORE;
        cache = buf[pos++];
        bits = 8;
        v = cache;
      }
      const zeros = Math.clz32(v) - 32 + bits;
      q += zeros;
      bits -= zeros + 1;
      while (bits < k) {
        if (pos >= lim) throw NEED_MORE;
        cache = (cache << 8) | buf[pos++];
        bits += 8;
      }
      bits -= k;
      const u = q * scale + ((cache >>> bits) & mask);
      out[i] = u & 1 ? -(u + 1) / 2 : u / 2;
    }
    br.pos = pos;
    br.cache = cache;
    br.bits = bits;
  }

  // ------------------------------------------------------------------------------------------------ frame decoder

  function newStats() {
    return {
      frames: 0,
      constant: 0,
      verbatim: 0,
      fixed: 0,
      lpc: 0,
      lpcOrders: {},
      wastedBits: 0,
      escapedPartitions: 0,
      rice5: 0,
      independent: 0,
      leftSide: 0,
      rightSide: 0,
      midSide: 0,
      variableBlocks: 0
    };
  }

  // info: { sampleRate, channels, bitsPerSample } from STREAMINFO (for the header codes that defer to it)
  function createFrameContext(info) {
    return { info, chan: [], size: 0, reader: new BitReader(), qcoef: new Int32Array(32), base: 0, stats: newStats() };
  }

  function frameError(ctx, start, what) {
    return new Error(`FLAC: ${what} (frame at byte ${ctx.base + start})`);
  }

  function readCodedNumber(ctx, br, start) {
    const b0 = br.read(8);
    if (b0 < 0x80) return b0;
    let extra;
    let v;
    if (b0 >= 0xc0 && b0 < 0xe0) [extra, v] = [1, b0 & 0x1f];
    else if (b0 >= 0xe0 && b0 < 0xf0) [extra, v] = [2, b0 & 0x0f];
    else if (b0 >= 0xf0 && b0 < 0xf8) [extra, v] = [3, b0 & 0x07];
    else if (b0 >= 0xf8 && b0 < 0xfc) [extra, v] = [4, b0 & 0x03];
    else if (b0 >= 0xfc && b0 < 0xfe) [extra, v] = [5, b0 & 0x01];
    else if (b0 === 0xfe) [extra, v] = [6, 0];
    else throw frameError(ctx, start, "invalid coded frame number");
    for (let i = 0; i < extra; i++) {
      const b = br.read(8);
      if ((b & 0xc0) !== 0x80) throw frameError(ctx, start, "invalid coded frame number");
      v = v * 64 + (b & 0x3f);
    }
    return v;
  }

  function decodeResidual(ctx, br, x, n, order, start) {
    const method = br.read(2);
    if (method > 1) throw frameError(ctx, start, "reserved residual coding method");
    const partOrder = br.read(4);
    const count = 1 << partOrder;
    if (n % count !== 0 || n >> partOrder < order) {
      throw frameError(ctx, start, `invalid partition order ${partOrder} for ${n} samples`);
    }
    const psize = n >> partOrder;
    const pbits = method ? 5 : 4;
    const escape = method ? 31 : 15;
    if (method) ctx.stats.rice5++;
    let i = order;
    for (let p = 0; p < count; p++) {
      const end = (p + 1) * psize;
      const k = br.read(pbits);
      if (k === escape) {
        const raw = br.read(5);
        ctx.stats.escapedPartitions++;
        for (; i < end; i++) x[i] = br.readSigned(raw);
      } else {
        readRice(br, x, i, end, k);
      }
      i = end;
    }
  }

  function restoreFixed(x, n, order) {
    if (order === 1) {
      for (let i = 1; i < n; i++) x[i] += x[i - 1];
    } else if (order === 2) {
      for (let i = 2; i < n; i++) x[i] += 2 * x[i - 1] - x[i - 2];
    } else if (order === 3) {
      for (let i = 3; i < n; i++) x[i] += 3 * (x[i - 1] - x[i - 2]) + x[i - 3];
    } else if (order === 4) {
      for (let i = 4; i < n; i++) x[i] += 4 * (x[i - 1] + x[i - 3]) - 6 * x[i - 2] - x[i - 4];
    }
  }

  // Sums stay exact in doubles: |coefficient| < 2^15, |sample| <= 2^32 (a 33-bit side channel), 32 terms.
  // Orders up to 8 run as one 8-tap expression, as in lpcResidual.
  function restoreLpc(x, n, q, order, shift) {
    const inv = INV_POW2[shift];
    const head = order <= 8 ? Math.min(n, 8) : n;
    for (let i = order; i < head; i++) {
      let s = 0;
      for (let j = 0; j < order; j++) s += q[j] * x[i - 1 - j];
      x[i] += Math.floor(s * inv);
    }
    if (order > 8) return;
    const [q0, q1, q2, q3, q4, q5, q6, q7] = taps8(q, order);
    for (let i = Math.max(order, 8); i < n; i++) {
      const s =
        q0 * x[i - 1] + q1 * x[i - 2] + q2 * x[i - 3] + q3 * x[i - 4] +
        q4 * x[i - 5] + q5 * x[i - 6] + q6 * x[i - 7] + q7 * x[i - 8];
      x[i] += Math.floor(s * inv);
    }
  }

  function decodeSubframe(ctx, br, x, n, sbps, start) {
    const stats = ctx.stats;
    if (br.read(1) !== 0) throw frameError(ctx, start, "subframe padding bit set");
    const type = br.read(6);
    let wasted = 0;
    if (br.read(1) === 1) wasted = br.readUnary() + 1;
    const bits = sbps - wasted;
    if (bits < 1) throw frameError(ctx, start, "more wasted bits than the sample size");
    if (type === 0) {
      x.fill(br.readSigned(bits), 0, n);
      stats.constant++;
    } else if (type === 1) {
      for (let i = 0; i < n; i++) x[i] = br.readSigned(bits);
      stats.verbatim++;
    } else if (type >= 8 && type <= 12) {
      const order = type - 8;
      if (order > n) throw frameError(ctx, start, "fixed predictor order above the block size");
      for (let i = 0; i < order; i++) x[i] = br.readSigned(bits);
      decodeResidual(ctx, br, x, n, order, start);
      restoreFixed(x, n, order);
      stats.fixed++;
    } else if (type >= 32) {
      const order = type - 31;
      if (order > n) throw frameError(ctx, start, "LPC order above the block size");
      for (let i = 0; i < order; i++) x[i] = br.readSigned(bits);
      const precision = br.read(4) + 1;
      if (precision === 16) throw frameError(ctx, start, "invalid LPC coefficient precision");
      const shift = br.readSigned(5);
      if (shift < 0) throw frameError(ctx, start, "negative LPC shift");
      const q = ctx.qcoef;
      for (let j = 0; j < order; j++) q[j] = br.readSigned(precision);
      decodeResidual(ctx, br, x, n, order, start);
      restoreLpc(x, n, q, order, shift);
      stats.lpc++;
      stats.lpcOrders[order] = (stats.lpcOrders[order] || 0) + 1;
    } else {
      throw frameError(ctx, start, `reserved subframe type ${type}`);
    }
    if (wasted > 0) {
      const m = POW2[wasted];
      for (let i = 0; i < n; i++) x[i] *= m;
      stats.wastedBits++;
    }
  }

  /**
   * Decodes the frame at buf[start..) (it must end by `end`, else NEED_MORE) into ctx.chan (one Float64Array per
   * channel, before stereo decorrelation). Returns { blockSize, number, variable, assignment, sampleRate, bytes }.
   */
  function decodeFrame(ctx, buf, start, end) {
    const info = ctx.info;
    if (end - start < 2) throw NEED_MORE;
    if (buf[start] !== 0xff || (buf[start + 1] & 0xfe) !== 0xf8) throw frameError(ctx, start, "lost sync: no frame header");
    const variable = (buf[start + 1] & 1) === 1;
    const br = ctx.reader;
    br.reset(buf, start + 2, end);
    const bsCode = br.read(4);
    const srCode = br.read(4);
    const chCode = br.read(4);
    const ssCode = br.read(3);
    const reserved = br.read(1);
    const number = readCodedNumber(ctx, br, start);
    // the header's length is known before its codes are checked, so a damaged header reports its CRC
    let blockSize = 0;
    if (bsCode === 1) blockSize = 192;
    else if (bsCode >= 2 && bsCode <= 5) blockSize = 576 << (bsCode - 2);
    else if (bsCode === 6) blockSize = br.read(8) + 1;
    else if (bsCode === 7) blockSize = br.read(16) + 1;
    else if (bsCode >= 8) blockSize = 256 << (bsCode - 8);
    let sampleRate = info.sampleRate;
    if (srCode >= 1 && srCode < 12) sampleRate = RATE_OF_CODE[srCode];
    else if (srCode === 12) sampleRate = br.read(8) * 1000;
    else if (srCode === 13) sampleRate = br.read(16);
    else if (srCode === 14) sampleRate = br.read(16) * 10;
    const headerEnd = br.bytePos();
    if (br.read(8) !== crc8(buf, start, headerEnd)) throw frameError(ctx, start, "frame header CRC-8 mismatch");
    if (reserved !== 0) throw frameError(ctx, start, "reserved bit set in the frame header");
    if (bsCode === 0) throw frameError(ctx, start, "reserved block size code");
    if (srCode === 15) throw frameError(ctx, start, "invalid sample rate code");
    if (chCode > MID_SIDE) throw frameError(ctx, start, "reserved channel assignment");
    const channels = chCode <= INDEPENDENT_MAX ? chCode + 1 : 2;
    const bps = ssCode === 0 ? info.bitsPerSample : SIZE_OF_CODE[ssCode];
    if (bps < 0) throw frameError(ctx, start, "reserved sample size code");
    if (channels !== info.channels) throw frameError(ctx, start, `${channels} channels, STREAMINFO says ${info.channels}`);
    if (bps !== info.bitsPerSample) throw frameError(ctx, start, `${bps}-bit samples, STREAMINFO says ${info.bitsPerSample}`);

    if (ctx.size < blockSize || ctx.chan.length < channels) {
      ctx.size = Math.max(ctx.size, blockSize);
      ctx.chan = [];
      for (let c = 0; c < channels; c++) ctx.chan.push(new Float64Array(ctx.size));
    }
    for (let c = 0; c < channels; c++) {
      const side = (chCode === LEFT_SIDE && c === 1) || (chCode === RIGHT_SIDE && c === 0) || (chCode === MID_SIDE && c === 1);
      decodeSubframe(ctx, br, ctx.chan[c], blockSize, bps + (side ? 1 : 0), start);
    }
    br.alignByte();
    const crcPos = br.bytePos();
    if (br.read(16) !== crc16(buf, start, crcPos)) throw frameError(ctx, start, "frame CRC-16 mismatch");

    const stats = ctx.stats;
    stats.frames++;
    if (variable) stats.variableBlocks++;
    if (chCode === LEFT_SIDE) stats.leftSide++;
    else if (chCode === RIGHT_SIDE) stats.rightSide++;
    else if (chCode === MID_SIDE) stats.midSide++;
    else stats.independent++;
    return { blockSize, number, variable, assignment: chCode, sampleRate, bytes: crcPos + 2 - start };
  }

  // Undoes the stereo decorrelation from ctx.chan into the Int32Arrays dest[c][off..off+n).
  function emitFrame(ctx, assignment, n, dest, off) {
    const ch = ctx.chan;
    if (assignment <= INDEPENDENT_MAX) {
      for (let c = 0; c < dest.length; c++) dest[c].set(ch[c].subarray(0, n), off);
      return;
    }
    const a = ch[0];
    const b = ch[1];
    const L = dest[0];
    const R = dest[1];
    if (assignment === LEFT_SIDE) {
      for (let i = 0; i < n; i++) {
        L[off + i] = a[i];
        R[off + i] = a[i] - b[i];
      }
    } else if (assignment === RIGHT_SIDE) {
      for (let i = 0; i < n; i++) {
        L[off + i] = a[i] + b[i];
        R[off + i] = b[i];
      }
    } else {
      for (let i = 0; i < n; i++) {
        const s = b[i];
        const m = a[i] * 2 + (s & 1); // the bit the encoder's (L + R) >> 1 dropped is the side's lowest bit
        L[off + i] = (m + s) / 2;
        R[off + i] = (m - s) / 2;
      }
    }
  }

  // ------------------------------------------------------------------------------------------------ metadata

  function newMeta() {
    return { info: null, vendor: "", tags: {}, seekPoints: [], blocks: 0 };
  }

  function u32be(b, o) {
    return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  }

  function parseMetadataBlock(meta, type, b, o, len) {
    if (meta.blocks === 0 && type !== 0) throw new Error("FLAC: the first metadata block is not STREAMINFO");
    meta.blocks++;
    if (type === 0) {
      if (meta.info) throw new Error("FLAC: more than one STREAMINFO block");
      if (len < 34) throw new Error("FLAC: STREAMINFO block too short");
      let md5Hex = "";
      for (let i = 0; i < 16; i++) md5Hex += hex2(b[o + 18 + i]);
      meta.info = {
        minBlockSize: (b[o] << 8) | b[o + 1],
        maxBlockSize: (b[o + 2] << 8) | b[o + 3],
        minFrameSize: (b[o + 4] << 16) | (b[o + 5] << 8) | b[o + 6],
        maxFrameSize: (b[o + 7] << 16) | (b[o + 8] << 8) | b[o + 9],
        sampleRate: (b[o + 10] << 12) | (b[o + 11] << 4) | (b[o + 12] >> 4),
        channels: ((b[o + 12] >> 1) & 7) + 1,
        bitsPerSample: (((b[o + 12] & 1) << 4) | (b[o + 13] >> 4)) + 1,
        totalSamples: (b[o + 13] & 15) * 4294967296 + u32be(b, o + 14),
        md5Hex
      };
      if (meta.info.bitsPerSample < 4) throw new Error("FLAC: STREAMINFO gives fewer than 4 bits per sample");
    } else if (type === 3) {
      if (len % 18 !== 0) throw new Error("FLAC: SEEKTABLE length is not a multiple of 18");
      for (let p = o; p < o + len; p += 18) {
        const hiWord = u32be(b, p);
        const loWord = u32be(b, p + 4);
        if (hiWord === 0xffffffff && loWord === 0xffffffff) {
          meta.seekPoints.push({ sampleNumber: null, offset: null, frameSamples: null, placeholder: true });
        } else {
          meta.seekPoints.push({
            sampleNumber: hiWord * 4294967296 + loWord,
            offset: u32be(b, p + 8) * 4294967296 + u32be(b, p + 12),
            frameSamples: (b[p + 16] << 8) | b[p + 17],
            placeholder: false
          });
        }
      }
    } else if (type === 4) {
      const end = o + len;
      const u32le = (p) => {
        if (p + 4 > end) throw new Error("FLAC: VORBIS_COMMENT block is truncated");
        return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
      };
      let p = o;
      const vendorLen = u32le(p);
      p += 4;
      if (p + vendorLen > end) throw new Error("FLAC: VORBIS_COMMENT block is truncated");
      meta.vendor = utf8Decode(b, p, p + vendorLen);
      p += vendorLen;
      const count = u32le(p);
      p += 4;
      for (let i = 0; i < count; i++) {
        const clen = u32le(p);
        p += 4;
        if (p + clen > end) throw new Error("FLAC: VORBIS_COMMENT block is truncated");
        const entry = utf8Decode(b, p, p + clen);
        p += clen;
        const eq = entry.indexOf("=");
        if (eq <= 0) continue;
        const key = entry.slice(0, eq).toUpperCase();
        const value = entry.slice(eq + 1);
        const had = meta.tags[key];
        meta.tags[key] = had === undefined ? value : [].concat(had, value);
      }
    } else if (type === 127) {
      throw new Error("FLAC: invalid metadata block type 127");
    }
    // PADDING, APPLICATION, CUESHEET, PICTURE and reserved types are skipped
  }

  function firstSampleOf(f, fixedBlock) {
    return f.variable ? f.number : f.number * fixedBlock;
  }

  // ------------------------------------------------------------------------------------------------ decoders

  /**
   * decode(bytes) -> { sampleRate, channels, bitsPerSample, totalSamples (STREAMINFO), decodedSamples, md5Hex
   * (STREAMINFO), computedMd5Hex, samples: [Int32Array per channel], tags, vendor, seekPoints, minBlockSize,
   * maxBlockSize, minFrameSize, maxFrameSize, audioOffset, frames: [{ offset, bytes, firstSample, blockSize }],
   * stats }
   */
  function decode(bytes) {
    const buf = asBytes(bytes);
    if (buf.length < 4 || buf[0] !== 0x66 || buf[1] !== 0x4c || buf[2] !== 0x61 || buf[3] !== 0x43) {
      throw new Error('FLAC: not a FLAC stream (no "fLaC" marker)');
    }
    const meta = newMeta();
    let pos = 4;
    for (;;) {
      if (pos + 4 > buf.length) throw new Error("FLAC: the stream ends inside its metadata");
      const h = buf[pos];
      const len = (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3];
      if (pos + 4 + len > buf.length) throw new Error("FLAC: the stream ends inside its metadata");
      parseMetadataBlock(meta, h & 0x7f, buf, pos + 4, len);
      pos += 4 + len;
      if (h & 0x80) break;
    }
    const info = meta.info;
    const ctx = createFrameContext(info);
    const audioOffset = pos;
    const bytesPerSample = (info.bitsPerSample + 7) >> 3;
    let cap = Math.min(info.totalSamples, 1 << 25); // grown as needed: STREAMINFO may be wrong
    let out = [];
    for (let c = 0; c < info.channels; c++) out.push(new Int32Array(cap));
    let count = 0;
    let fixedBlock = info.minBlockSize === info.maxBlockSize ? info.maxBlockSize : 0;
    const frames = [];
    const md5 = createMd5();
    let scratch = new Uint8Array(0);
    while (pos < buf.length) {
      let f;
      try {
        f = decodeFrame(ctx, buf, pos, buf.length);
      } catch (err) {
        if (err === NEED_MORE) throw new Error(`FLAC: the stream ends inside the frame at byte ${pos}`);
        throw err;
      }
      const n = f.blockSize;
      if (count + n > cap) {
        cap = Math.max(cap * 2, count + n, 65536);
        out = out.map((a) => {
          const next = new Int32Array(cap);
          next.set(a.subarray(0, count));
          return next;
        });
      }
      emitFrame(ctx, f.assignment, n, out, count);
      if (scratch.length < n * info.channels * bytesPerSample) scratch = new Uint8Array(n * info.channels * bytesPerSample);
      md5Samples(md5, out, count, n, bytesPerSample, scratch);
      if (!fixedBlock && !f.variable) fixedBlock = n;
      frames.push({ offset: pos, bytes: f.bytes, firstSample: firstSampleOf(f, fixedBlock), blockSize: n });
      count += n;
      pos += f.bytes;
    }
    return {
      sampleRate: info.sampleRate,
      channels: info.channels,
      bitsPerSample: info.bitsPerSample,
      totalSamples: info.totalSamples,
      decodedSamples: count,
      md5Hex: info.md5Hex,
      computedMd5Hex: md5.digestHex(),
      samples: out.map((a) => (a.length === count ? a : a.slice(0, count))),
      tags: meta.tags,
      vendor: meta.vendor,
      seekPoints: meta.seekPoints,
      minBlockSize: info.minBlockSize,
      maxBlockSize: info.maxBlockSize,
      minFrameSize: info.minFrameSize,
      maxFrameSize: info.maxFrameSize,
      audioOffset,
      frames,
      stats: ctx.stats
    };
  }

  /**
   * createStreamDecoder() -> { push(slice) -> [{ samples, firstSample, byteOffset, byteLength }], finish() ->
   * { sampleRate, channels, bitsPerSample, totalSamples, decodedSamples, md5Hex, computedMd5Hex, ok, tags,
   * vendor, seekPoints, frames, stats } }. Slices may split anything anywhere.
   *
   * A frame carries no length, so the bytes are scanned with a running CRC-16: over a whole frame, its own
   * CRC included, it comes to 0. Only there (and before a sync code) is a decode tried, so frames are not
   * decoded over and over however the slices fall. A frame that runs on far past any valid size is reported
   * as corrupt without waiting for the end of the stream.
   */
  function createStreamDecoder() {
    let buf = new Uint8Array(65536);
    let start = 0; // unread bytes are buf[start..end)
    let end = 0;
    let base = 0; // stream offset of buf[0]
    let phase = 0; // 0 "fLaC", 1 metadata, 2 frames, 3 finished
    const meta = newMeta();
    let ctx = null;
    let scanned = 0; // bytes of the current frame scanned so far, and their CRC-16
    let crc = 0;
    let maxFrameBytes = 0;
    let fixedBlock = 0;
    let bytesPerSample = 0;
    let decoded = 0;
    const md5 = createMd5();
    let scratch = new Uint8Array(0);

    function append(data) {
      const n = data.length;
      if (end + n > buf.length) {
        if (start > 0) {
          buf.copyWithin(0, start, end);
          base += start;
          end -= start;
          start = 0;
        }
        if (end + n > buf.length) {
          const next = new Uint8Array(Math.max(end + n, buf.length * 2));
          next.set(buf.subarray(0, end));
          buf = next;
        }
      }
      buf.set(data, end);
      end += n;
    }

    function startFrames() {
      const info = meta.info;
      ctx = createFrameContext(info);
      const maxBlock = info.maxBlockSize >= 16 ? info.maxBlockSize : 65535;
      // twice a VERBATIM frame: no encoder makes a frame anywhere near that
      maxFrameBytes = 1024 + 2 * Math.ceil((maxBlock * info.channels * (info.bitsPerSample + 1)) / 8);
      fixedBlock = info.minBlockSize === info.maxBlockSize ? info.maxBlockSize : 0;
      bytesPerSample = (info.bitsPerSample + 7) >> 3;
    }

    function decodeAt(frameEnd, out) {
      ctx.base = base;
      const f = decodeFrame(ctx, buf, start, frameEnd);
      const n = f.blockSize;
      const samples = [];
      for (let c = 0; c < meta.info.channels; c++) samples.push(new Int32Array(n));
      emitFrame(ctx, f.assignment, n, samples, 0);
      if (scratch.length < n * samples.length * bytesPerSample) scratch = new Uint8Array(n * samples.length * bytesPerSample);
      md5Samples(md5, samples, 0, n, bytesPerSample, scratch);
      if (!fixedBlock && !f.variable) fixedBlock = n;
      out.push({ samples, firstSample: firstSampleOf(f, fixedBlock), byteOffset: base + start, byteLength: f.bytes });
      decoded += n;
      start += f.bytes;
      scanned = 0;
      crc = 0;
    }

    function run(final) {
      const out = [];
      for (;;) {
        const avail = end - start;
        if (phase === 0) {
          if (avail < 4) break;
          if (buf[start] !== 0x66 || buf[start + 1] !== 0x4c || buf[start + 2] !== 0x61 || buf[start + 3] !== 0x43) {
            throw new Error('FLAC: not a FLAC stream (no "fLaC" marker)');
          }
          start += 4;
          phase = 1;
          continue;
        }
        if (phase === 1) {
          if (avail < 4) break;
          const h = buf[start];
          const len = (buf[start + 1] << 16) | (buf[start + 2] << 8) | buf[start + 3];
          if (avail < 4 + len) break;
          parseMetadataBlock(meta, h & 0x7f, buf, start + 4, len);
          start += 4 + len;
          if (h & 0x80) {
            startFrames();
            phase = 2;
          }
          continue;
        }
        if (avail === 0) break;
        if (avail >= 2 && (buf[start] !== 0xff || (buf[start + 1] & 0xfe) !== 0xf8)) {
          throw new Error(`FLAC: lost sync: no frame header at byte ${base + start}`);
        }
        let took = false;
        while (scanned < avail) {
          crc = ((crc << 8) & 0xffff) ^ CRC16[(crc >>> 8) ^ buf[start + scanned]];
          scanned++;
          // a frame ends where the CRC comes to 0 and the next frame's sync code (or the data so far) begins
          const p = start + scanned;
          if (
            crc === 0 &&
            scanned >= 10 &&
            (p + 1 < end ? buf[p] === 0xff && (buf[p + 1] & 0xfe) === 0xf8 : p === end || buf[p] === 0xff)
          ) {
            const stats = { ...ctx.stats, lpcOrders: { ...ctx.stats.lpcOrders } };
            try {
              decodeAt(p, out);
              took = true;
              break;
            } catch (err) {
              if (err !== NEED_MORE) throw err;
              ctx.stats = stats; // a false end: nothing of the attempt is counted
            }
          }
        }
        if (took) continue;
        if (final || scanned > maxFrameBytes) {
          try {
            decodeAt(end, out); // throws the real error of a corrupt frame
            continue;
          } catch (err) {
            if (err !== NEED_MORE) throw err;
            throw new Error(
              final
                ? `FLAC: the stream ends inside the frame at byte ${base + start}`
                : `FLAC: no valid frame within ${scanned} bytes of byte ${base + start}`
            );
          }
        }
        break;
      }
      if (final && phase < 2) {
        throw new Error(phase === 0 ? 'FLAC: not a FLAC stream (no "fLaC" marker)' : "FLAC: the stream ends inside its metadata");
      }
      return out;
    }

    return {
      push(slice) {
        if (phase === 3) throw new Error("FLAC: push() after finish()");
        append(asBytes(slice));
        return run(false);
      },
      finish() {
        if (phase === 3) throw new Error("FLAC: finish() was already called");
        const frames = run(true);
        phase = 3;
        const info = meta.info;
        const computedMd5Hex = md5.digestHex();
        return {
          sampleRate: info.sampleRate,
          channels: info.channels,
          bitsPerSample: info.bitsPerSample,
          totalSamples: info.totalSamples,
          decodedSamples: decoded,
          md5Hex: info.md5Hex,
          computedMd5Hex,
          ok: computedMd5Hex === info.md5Hex && decoded === info.totalSamples,
          tags: meta.tags,
          vendor: meta.vendor,
          seekPoints: meta.seekPoints,
          frames,
          stats: ctx.stats
        };
      }
    };
  }

  return { createEncoder, decode, createStreamDecoder, createMd5 };
});
