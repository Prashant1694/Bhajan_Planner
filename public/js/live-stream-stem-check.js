/**
 * The stems' check after Stop: both stems' format, the same number of frames (sample-aligned), and a SHA-256
 * of their PCM, compared with the fingerprint the bridge took while recording (a stem changed or damaged since
 * is reported). The stems are then edited in the user's own DAW; nothing here changes them.
 * DOM-free; the studio passes in file access and hashing. Tested in tests/studioStemCheck.test.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStreamStemCheck = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  // ---- WAV header ---------------------------------------------------------------------------------
  /**
   * Reads a WAV header (the first bytes of the file): { formatTag, channels, sampleRate, bitDepth, blockAlign,
   * dataOffset, dataBytes } or null. A data size of 0 or past the end (a crash) is taken from fileSize.
   */
  function parseWavHeader(bytes, fileSize) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (b.length < 12) return null;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const tag = (o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
    if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
    let pos = 12;
    let fmt = null;
    while (pos + 8 <= b.length) {
      const id = tag(pos);
      const len = dv.getUint32(pos + 4, true);
      if (id === "fmt " && pos + 24 <= b.length) {
        let formatTag = dv.getUint16(pos + 8, true);
        if (formatTag === 0xfffe && pos + 34 <= b.length) formatTag = dv.getUint16(pos + 32, true);
        fmt = {
          formatTag,
          channels: dv.getUint16(pos + 10, true),
          sampleRate: dv.getUint32(pos + 12, true),
          blockAlign: dv.getUint16(pos + 20, true),
          bitDepth: dv.getUint16(pos + 22, true)
        };
      } else if (id === "data") {
        if (!fmt) return null;
        const dataOffset = pos + 8;
        const total = Number(fileSize) || b.length;
        const avail = Math.max(0, total - dataOffset);
        const dataBytes = len === 0 || len > avail ? avail - (avail % Math.max(1, fmt.blockAlign)) : len;
        return Object.assign({}, fmt, { dataOffset, dataBytes });
      }
      pos += 8 + len + (len & 1);
    }
    return null;
  }

  // ---- stem verification --------------------------------------------------------------------------
  /**
   * stems: [{ role: "ch1" | "ch2", file }], options: {
   *   hashPcm(file, header) -> Promise<hex> (the PCM bytes' SHA-256; the studio asks the bridge when it can),
   *   recorded: { ch1, ch2 } (fingerprints taken while recording), expected: journal.stems.stems (an earlier
   *   check), bitExact, source: "bridge" | "browser" }
   * -> { ok, aligned, frameDiff, bitExact, stems: [...], problems: [...] }
   */
  async function verifyStems(stems, options = {}) {
    const problems = [];
    const out = [];
    const label = (role) => (role === "ch1" ? "CH1 (vocals)" : role === "ch2" ? "CH2 (instruments)" : role);
    for (const s of stems || []) {
      if (!s || !s.file) continue;
      const file = s.file;
      let header = null;
      try {
        header = parseWavHeader(new Uint8Array(await file.slice(0, 65536).arrayBuffer()), file.size);
      } catch (_) {
        header = null;
      }
      const entry = { role: s.role, name: file.name, bytes: file.size, frames: null, sampleRate: null, bitDepth: null, pcmSha256: null, recordedPcmSha256: null, source: options.source || null };
      out.push(entry);
      if (!header) {
        problems.push(`${label(s.role)}: not a readable WAV file.`);
        continue;
      }
      entry.sampleRate = header.sampleRate;
      entry.bitDepth = header.bitDepth;
      entry.frames = Math.floor(header.dataBytes / Math.max(1, header.blockAlign));
      if (header.channels !== 1) problems.push(`${label(s.role)}: ${header.channels} channels (a stem is mono).`);
      if (![1, 3].includes(header.formatTag)) problems.push(`${label(s.role)}: unexpected WAV encoding (${header.formatTag}).`);
      if (![44100, 48000, 88200, 96000].includes(header.sampleRate)) problems.push(`${label(s.role)}: unusual sample rate ${header.sampleRate} Hz.`);
      if (entry.frames === 0) problems.push(`${label(s.role)}: empty.`);
      if (typeof options.hashPcm === "function") {
        try {
          entry.pcmSha256 = await options.hashPcm(file, header);
        } catch (err) {
          problems.push(`${label(s.role)}: could not be read to the end (${err.message}).`);
        }
      }
      const rec = options.recorded && options.recorded[s.role];
      if (rec) {
        entry.recordedPcmSha256 = rec;
        if (entry.pcmSha256 && entry.pcmSha256 !== rec) problems.push(`${label(s.role)} on disk differs from what was recorded.`);
      }
      const before = Array.isArray(options.expected) ? options.expected.find((e) => e && e.role === s.role) : null;
      if (before && before.pcmSha256 && entry.pcmSha256 && before.pcmSha256 !== entry.pcmSha256) {
        problems.push(`${label(s.role)} changed since it was checked on ${String(options.expectedAt || "").slice(0, 10) || "an earlier day"}.`);
      }
    }
    const withFrames = out.filter((e) => Number.isFinite(e.frames));
    let frameDiff = null;
    let aligned = null;
    if (withFrames.length === 2) {
      frameDiff = Math.abs(withFrames[0].frames - withFrames[1].frames);
      aligned = frameDiff === 0 && withFrames[0].sampleRate === withFrames[1].sampleRate;
      if (withFrames[0].sampleRate !== withFrames[1].sampleRate) problems.push("The two stems have different sample rates.");
      else if (frameDiff > 0) {
        const short = withFrames[0].frames < withFrames[1].frames ? withFrames[0] : withFrames[1];
        problems.push(`${label(short.role)} is ${frameDiff} frames (${(frameDiff / short.sampleRate).toFixed(3)} s) shorter than the other stem.`);
      }
    } else if (out.length < 2) {
      problems.push(out.length ? "Only one stem was found." : "No stems were found.");
    }
    return {
      ok: problems.length === 0,
      aligned,
      frameDiff,
      bitExact: options.bitExact == null ? null : Boolean(options.bitExact),
      stems: out,
      problems
    };
  }

  return {
    parseWavHeader,
    verifyStems
  };
});
