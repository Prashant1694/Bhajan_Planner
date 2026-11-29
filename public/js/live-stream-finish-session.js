/**
 * "Finish Session": the pieces between Stop and Published that are not the DAW itself.
 * - The export formats (WAV, FLAC, MP3, AAC, Opus), with what each needs and how big it gets.
 * - Stem verification: both stems' format, the same number of frames (sample-aligned), and a SHA-256 of
 *   their PCM, compared with the fingerprint the bridge took while recording and, when a session is opened
 *   again, with the one in its journal (a stem changed or damaged since recording is reported).
 * - Lining up the live stream copy with the stems (level envelopes cross-correlated), so an edit can be
 *   compared with what listeners heard at the same moment.
 * DOM-free; the studio passes in file access and hashing. Tested in tests/studioFinishSession.test.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStreamFinishSession = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  // ---- export formats -----------------------------------------------------------------------------
  // kbps: the bitrate of a lossy format; ratio: a lossless format's typical size against WAV of the same
  // bit depth (bhajan recordings: voice, harmonium, tabla). needs: what the browser must offer.
  const FORMATS = [
    { id: "wav_24", label: "WAV 24-bit", ext: "wav", container: "wav", lossy: false, bitDepth: 24, mime: "audio/wav" },
    { id: "wav_16", label: "WAV 16-bit (TPDF dither)", ext: "wav", container: "wav", lossy: false, bitDepth: 16, mime: "audio/wav" },
    { id: "flac_24", label: "FLAC 24-bit (lossless)", ext: "flac", container: "flac", lossy: false, bitDepth: 24, ratio: 0.62, mime: "audio/flac" },
    { id: "flac_16", label: "FLAC 16-bit (lossless, TPDF dither)", ext: "flac", container: "flac", lossy: false, bitDepth: 16, ratio: 0.55, mime: "audio/flac" },
    { id: "mp3_320", label: "MP3 320 kbps", ext: "mp3", container: "mp3", lossy: true, kbps: 320, mime: "audio/mpeg" },
    { id: "mp3_192", label: "MP3 192 kbps", ext: "mp3", container: "mp3", lossy: true, kbps: 192, mime: "audio/mpeg" },
    { id: "mp3_128", label: "MP3 128 kbps", ext: "mp3", container: "mp3", lossy: true, kbps: 128, mime: "audio/mpeg" },
    { id: "mp3_112", label: "MP3 112 kbps", ext: "mp3", container: "mp3", lossy: true, kbps: 112, mime: "audio/mpeg" },
    { id: "aac_192", label: "AAC 192 kbps (.m4a)", ext: "m4a", container: "m4a", codec: "mp4a.40.2", lossy: true, kbps: 192, mime: "audio/mp4", needs: "aac" },
    { id: "aac_160", label: "AAC 160 kbps (.m4a)", ext: "m4a", container: "m4a", codec: "mp4a.40.2", lossy: true, kbps: 160, mime: "audio/mp4", needs: "aac" },
    { id: "aac_128", label: "AAC 128 kbps (.m4a)", ext: "m4a", container: "m4a", codec: "mp4a.40.2", lossy: true, kbps: 128, mime: "audio/mp4", needs: "aac" },
    { id: "opus_192", label: "Opus 192 kbps", ext: "opus", container: "ogg", codec: "opus", lossy: true, kbps: 192, mime: "audio/ogg", needs: "opus", rate: 48000 },
    { id: "opus_128", label: "Opus 128 kbps", ext: "opus", container: "ogg", codec: "opus", lossy: true, kbps: 128, mime: "audio/ogg", needs: "opus", rate: 48000 },
    { id: "opus_96", label: "Opus 96 kbps", ext: "opus", container: "ogg", codec: "opus", lossy: true, kbps: 96, mime: "audio/ogg", needs: "opus", rate: 48000 }
  ];
  const LEGACY_IDS = { "wav-24": "wav_24", "wav-16-dither": "wav_16", "mp3-320": "mp3_320", "mp3-192": "mp3_192", "mp3-128": "mp3_128" };

  function formatById(id) {
    const key = LEGACY_IDS[id] || id;
    const f = FORMATS.find((x) => x.id === key);
    return f ? Object.assign({}, f) : null;
  }

  function listFormats() {
    return FORMATS.map((f) => Object.assign({}, f));
  }

  /** Expected file size in bytes (FLAC is an estimate; it depends on the music). */
  function estimateBytes(id, durationSec, sampleRate = 48000) {
    const f = formatById(id);
    const sec = Math.max(0, Number(durationSec) || 0);
    if (!f) return 0;
    if (f.lossy) return Math.round((f.kbps * 1000 * sec) / 8);
    const wav = sec * (f.rate || sampleRate) * 2 * (f.bitDepth / 8);
    return Math.round(f.container === "flac" ? wav * f.ratio : wav + 44);
  }

  /**
   * Which formats this browser can make. probe: { aac: bool, opus: bool } (WebCodecs AudioEncoder
   * isConfigSupported results); MP3, WAV and FLAC are made by the studio's own encoders.
   */
  function availableFormats(probe = {}) {
    return FORMATS.map((f) => Object.assign({}, f, { available: !f.needs || Boolean(probe[f.needs]) }));
  }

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

  // ---- the live stream copy against the stems ----------------------------------------------------
  /**
   * Loudness-like envelope for alignment: mean square per hop, in dB, of one or more channels mixed. scales:
   * per channel (1 / 32768 for 16-bit stem data), 1 when left out.
   */
  function alignmentEnvelope(channels, sampleRate, hopSec = 0.01, scales) {
    const all = channels || [];
    const k = [];
    const list = [];
    all.forEach((c, i) => {
      if (!c) return;
      list.push(c);
      k.push(scales && scales[i] != null ? Number(scales[i]) || 1 : 1);
    });
    const n = list.length ? Math.min(...list.map((c) => c.length)) : 0;
    const hop = Math.max(1, Math.round((Number(sampleRate) || 48000) * hopSec));
    const out = new Float32Array(Math.floor(n / hop));
    for (let w = 0; w < out.length; w += 1) {
      let sum = 0;
      for (let i = w * hop; i < (w + 1) * hop; i += 1) {
        let v = 0;
        for (let c = 0; c < list.length; c += 1) v += list[c][i] * k[c];
        sum += v * v;
      }
      out[w] = 10 * Math.log10(sum / hop + 1e-10);
    }
    return out;
  }

  /**
   * Offset of `reference` (the stream copy) against `programme` (the stems): refTime = stemTime + offsetSec.
   * Both are alignmentEnvelope()s with the same hop. Normalised cross-correlation of the envelopes' changes
   * over lags within +/- maxLagSec. -> { offsetSec, confidence (0..1), lagHops }
   */
  function alignEnvelopes(programme, reference, options = {}) {
    const hop = Number(options.hopSec) || 0.01;
    const maxLag = Math.round((options.maxLagSec == null ? 30 : Number(options.maxLagSec)) / hop);
    // Differences of the envelope: what matters is when the music changes, not its level or EQ.
    const diff = (env) => {
      const d = new Float32Array(Math.max(0, env.length - 1));
      for (let i = 1; i < env.length; i += 1) d[i - 1] = Math.max(-30, Math.min(30, env[i] - env[i - 1]));
      return d;
    };
    const a = diff(programme);
    const b = diff(reference);
    let best = { lag: 0, r: -Infinity };
    let second = -Infinity;
    for (let lag = -maxLag; lag <= maxLag; lag += 1) {
      // reference index = programme index + lag
      const i0 = Math.max(0, -lag);
      const i1 = Math.min(a.length, b.length - lag);
      if (i1 - i0 < 200) continue;
      let sab = 0;
      let saa = 0;
      let sbb = 0;
      for (let i = i0; i < i1; i += 1) {
        const x = a[i];
        const y = b[i + lag];
        sab += x * y;
        saa += x * x;
        sbb += y * y;
      }
      const r = saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
      if (r > best.r) {
        if (Math.abs(lag - best.lag) > 5) second = Math.max(second, best.r);
        best = { lag, r };
      } else if (Math.abs(lag - best.lag) > 5) {
        second = Math.max(second, r);
      }
    }
    if (!Number.isFinite(best.r)) return { offsetSec: 0, confidence: 0, lagHops: 0 };
    // Confident when the best match is clearly better than any other lag.
    const confidence = Math.max(0, Math.min(1, (best.r - Math.max(0, second)) / Math.max(1e-6, 1 - Math.max(0, second)) * 2));
    return { offsetSec: Math.round(best.lag * hop * 1000) / 1000, confidence: Math.round(confidence * 100) / 100, lagHops: best.lag, r: best.r };
  }

  /**
   * Where the reference should play for a timeline position: the main clip under the playhead gives the
   * stem time, the offset gives the reference time. items: DawEngine.computeTimelineLayout(...).items.
   * -> seconds in the reference, or null when the playhead is not over the recording.
   */
  function referenceTimeAt(items, timelineSec, offsetSec, sourceId) {
    const t = Number(timelineSec) || 0;
    const it = (items || []).find((x) => !x.clip.trackId && (!sourceId || x.clip.sourceId === sourceId) && t >= x.timelineStart && t < x.timelineEnd);
    if (!it) return null;
    return it.clip.sourceStart + (t - it.timelineStart) + (Number(offsetSec) || 0);
  }

  /** Stem time -> timeline time through the main clips (null if that moment was cut). */
  function sourceToTimeline(items, sourceSec, sourceId) {
    const s = Number(sourceSec) || 0;
    const it = (items || []).find((x) => !x.clip.trackId && (!sourceId || x.clip.sourceId === sourceId) && s >= x.clip.sourceStart && s < x.clip.sourceEnd);
    return it ? it.timelineStart + (s - it.clip.sourceStart) : null;
  }

  return {
    FORMATS,
    formatById,
    listFormats,
    availableFormats,
    estimateBytes,
    parseWavHeader,
    verifyStems,
    alignmentEnvelope,
    alignEnvelopes,
    referenceTimeAt,
    sourceToTimeline
  };
});
