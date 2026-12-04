/**
 * The Publish section's logic (DOM-free): the bhajan markers placed on the final edited MP3, the waveform built
 * from it a minute at a time, and what goes to the server. The page itself is public/js/live-stream-publish.js.
 *
 * A marker: { id, start (seconds, may have decimals while it is placed), submissionId (the plan row it is
 * linked to, or null), title, singer, deity, suggested (true until the user touches it) }. The server keeps
 * whole seconds: a marker is published at the second it falls in, so a jump never lands after the bhajan's
 * first note.
 *
 * Tested in tests/studioPublish.test.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStreamPublishModel = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const GENERIC_SINGER = "Samiti Singer";
  const SILENT_DB = -120;
  const DRAFT_KIND = "bhajan-planner-publish-draft";

  // ---- time ---------------------------------------------------------------------------------------------

  /** 3725 -> "1:02:05", 65 -> "1:05"; with tenths: "1:05.3". */
  function formatClock(sec, tenths) {
    const v = Math.max(0, Number(sec) || 0);
    const whole = Math.floor(v);
    const h = Math.floor(whole / 3600);
    const m = Math.floor((whole % 3600) / 60);
    const s = whole % 60;
    const base = h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
    return tenths ? `${base}.${Math.floor((v - whole) * 10 + 1e-6)}` : base;
  }

  /** "1:02:05", "62:05", "125", "2:05.5" -> seconds, or null when the text is not a time. */
  function parseClock(text) {
    const t = String(text == null ? "" : text).trim();
    if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return null;
    const [whole, frac] = t.split(".");
    const parts = whole.split(":").map(Number);
    if (parts.slice(1).some((p) => p > 59)) return null;
    const sec = parts.reduce((acc, p) => acc * 60 + p, 0);
    return frac ? sec + Number(`0.${frac}`) : sec;
  }

  // ---- markers ------------------------------------------------------------------------------------------

  let seq = 0;
  function newId() {
    seq += 1;
    return `m${Date.now().toString(36)}${seq.toString(36)}`;
  }

  const clampStart = (sec, durationSec) => {
    const v = Math.max(0, Number(sec) || 0);
    const d = Number(durationSec) || 0;
    return d > 0 ? Math.min(v, Math.max(0, d - 0.5)) : v;
  };

  function planItemTitle(p) {
    return String((p && (p.title || p.bhajan_title)) || "").trim();
  }

  function marker(fields) {
    const f = fields || {};
    const sid = Number(f.submissionId);
    return {
      id: f.id || newId(),
      start: Math.max(0, Number(f.start) || 0),
      submissionId: Number.isSafeInteger(sid) && sid > 0 ? sid : null,
      title: String(f.title || "").trim().slice(0, 140),
      singer: String(f.singer || "").trim().slice(0, 100),
      deity: String(f.deity || "").trim().slice(0, 60),
      suggested: Boolean(f.suggested)
    };
  }

  function sortMarkers(list) {
    return (list || []).slice().sort((a, b) => a.start - b.start);
  }

  function linkTo(m, planItem) {
    if (!planItem) return Object.assign({}, m, { submissionId: null, title: "", singer: "", deity: "", suggested: false });
    return Object.assign({}, m, {
      submissionId: Number(planItem.id) || null,
      title: planItemTitle(planItem),
      singer: String(planItem.singer_name || "").trim() || GENERIC_SINGER,
      deity: String(planItem.deity || "").trim(),
      suggested: false
    });
  }

  /**
   * The plan's bhajan a new marker at `sec` most likely starts: the next one after the bhajan of the marker
   * before it (bhajans are sung in the plan's order), skipping those already marked; else the first one not yet
   * marked; null when every planned bhajan has its marker.
   */
  function nextPlanItem(list, sec, plan) {
    const items = Array.isArray(plan) ? plan : [];
    if (!items.length) return null;
    const used = new Set((list || []).filter((m) => m.submissionId != null).map((m) => String(m.submissionId)));
    const before = sortMarkers(list).filter((m) => m.start <= sec && m.submissionId != null).pop();
    const from = before ? items.findIndex((p) => String(p.id) === String(before.submissionId)) + 1 : 0;
    for (let i = Math.max(0, from); i < items.length; i += 1) if (!used.has(String(items[i].id))) return items[i];
    for (let i = 0; i < items.length; i += 1) if (!used.has(String(items[i].id))) return items[i];
    return null;
  }

  /** A marker at `sec`, linked to the bhajan the plan says comes next. -> { list (sorted), marker } */
  function addMarker(list, sec, plan, durationSec) {
    const start = clampStart(sec, durationSec);
    const m = linkTo(marker({ start }), nextPlanItem(list, start, plan));
    if (!m.title) m.submissionId = null;
    return { list: sortMarkers((list || []).concat([m])), marker: m };
  }

  function updateMarker(list, id, patch) {
    return sortMarkers((list || []).map((m) => (m.id === id ? Object.assign({}, m, patch, { suggested: false }) : m)));
  }

  function moveMarker(list, id, sec, durationSec) {
    return updateMarker(list, id, { start: clampStart(sec, durationSec) });
  }

  function removeMarker(list, id) {
    return (list || []).filter((m) => m.id !== id);
  }

  /** Links a marker to a planned bhajan (planItem), or to a bhajan typed in ({ title, singer }). */
  function assignMarker(list, id, planItem, typed) {
    return sortMarkers((list || []).map((m) => {
      if (m.id !== id) return m;
      if (planItem) return linkTo(m, planItem);
      const t = typed || {};
      return Object.assign({}, m, {
        submissionId: null,
        title: String(t.title || "").trim().slice(0, 140),
        singer: String(t.singer || "").trim().slice(0, 100) || GENERIC_SINGER,
        deity: "",
        suggested: false
      });
    }));
  }

  // The markers before / after the playhead (a small tolerance, so the one under the playhead is skipped).
  function neighbour(list, sec, dir) {
    const sorted = sortMarkers(list);
    if (dir < 0) return sorted.filter((m) => m.start < sec - 0.25).pop() || null;
    return sorted.find((m) => m.start > sec + 0.25) || null;
  }

  // ---- in and out -----------------------------------------------------------------------------------------

  /**
   * Rows as the server and the studio keep them ({ submission_id, bhajan_title, singer_name, deity,
   * start_seconds }: the published markers, the ones taken live, the suggestions) -> markers.
   */
  function fromTimestamps(rows, options = {}) {
    return sortMarkers((Array.isArray(rows) ? rows : [])
      .filter((r) => r && Number.isFinite(Number(r.start_seconds)))
      .map((r) => marker({
        start: Number(r.start_seconds),
        submissionId: r.submission_id,
        title: r.bhajan_title,
        singer: r.singer_name,
        deity: r.deity,
        suggested: options.suggested != null ? options.suggested : r.suggested
      })));
  }

  /**
   * What the server publishes: sorted, each at its whole second, ending where the next begins (the last at the
   * end of the recording). Markers without a bhajan are left out.
   */
  function toTimestamps(list, durationSec) {
    const d = Math.floor(Number(durationSec) || 0);
    const rows = sortMarkers(list)
      .filter((m) => m.title)
      .map((m) => ({
        submission_id: m.submissionId || null,
        bhajan_title: m.title,
        singer_name: m.singer || GENERIC_SINGER,
        deity: m.deity || "",
        start_seconds: Math.floor(m.start)
      }));
    rows.forEach((r, i) => {
      const next = rows[i + 1];
      const end = next ? next.start_seconds : d;
      r.end_seconds = end > r.start_seconds ? end : null;
      r.order_index = i;
    });
    return rows;
  }

  /** The rows checkMarkers (live-stream-markers.js) reads. */
  function toCheckRows(list) {
    return sortMarkers(list).map((m) => ({
      submission_id: m.submissionId,
      bhajan_title: m.title || "Untitled",
      start_seconds: m.start,
      suggested: m.suggested
    }));
  }

  /**
   * Before publishing: { blocking: [text], warnings: [text] }. Blocking: no recording, a marker without a
   * bhajan, a marker past the end. Warnings (Markers.checkMarkers): planned bhajans without a marker, one
   * marked twice, suggestions not yet looked at, a bhajan not in the plan, another order than the plan's.
   */
  function reviewMarkers(list, plan, durationSec, Markers) {
    const blocking = [];
    const warnings = [];
    const untitled = (list || []).filter((m) => !m.title).length;
    if (untitled) blocking.push(`${untitled === 1 ? "One marker has" : `${untitled} markers have`} no bhajan yet: choose one, or remove ${untitled === 1 ? "it" : "them"}.`);
    if (Markers && typeof Markers.checkMarkers === "function") {
      const res = Markers.checkMarkers(toCheckRows((list || []).filter((m) => m.title)), { plan, durationSec });
      res.issues.forEach((x) => {
        if (x.type === "outside") blocking.push(x.message);
        else if (x.type !== "end" && x.type !== "overlap") warnings.push(x.message);
      });
    }
    return { blocking, warnings };
  }

  // ---- the upload ------------------------------------------------------------------------------------------

  /**
   * Where the final MP3 goes in the bucket: recordings/<date>/session-<date>/final-master-<checksum>.mp3. The
   * same file always gets the same key, so a second press of Publish continues an interrupted upload; a new
   * edit gets a new key, so no cached copy of the old one is ever served under the new link.
   */
  function storageKeyFor(sessionDate, sha256Hex, fileName) {
    const date = String(sessionDate || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Choose the session's date first.");
    const sum = String(sha256Hex || "").toLowerCase().replace(/[^0-9a-f]/g, "").slice(0, 12);
    const ext = (String(fileName || "").toLowerCase().match(/\.(mp3|m4a|aac|ogg|opus|wav|flac)$/) || [null, "mp3"])[1];
    return `recordings/${date}/session-${date}/final-master${sum ? `-${sum}` : ""}.${ext}`;
  }

  // ---- drafts (the markers survive a reload, per session date) ---------------------------------------------

  function serializeDraft({ sessionDate, title, file, markers }) {
    return JSON.stringify({
      kind: DRAFT_KIND,
      v: 1,
      sessionDate: String(sessionDate || ""),
      title: String(title || "").slice(0, 140),
      file: file ? { name: String(file.name || "").slice(0, 200), size: Number(file.size) || 0 } : null,
      savedAt: new Date().toISOString(),
      markers: sortMarkers(markers).map((m) => ({
        start: Math.round(m.start * 100) / 100,
        submissionId: m.submissionId,
        title: m.title,
        singer: m.singer,
        deity: m.deity,
        suggested: m.suggested || undefined
      }))
    });
  }

  function parseDraft(text) {
    try {
      const d = JSON.parse(String(text || ""));
      if (!d || d.kind !== DRAFT_KIND || !Array.isArray(d.markers)) return null;
      return {
        sessionDate: String(d.sessionDate || ""),
        title: String(d.title || ""),
        file: d.file && typeof d.file === "object" ? { name: String(d.file.name || ""), size: Number(d.file.size) || 0 } : null,
        savedAt: String(d.savedAt || ""),
        markers: sortMarkers(d.markers.filter((m) => m && Number.isFinite(Number(m.start))).map((m) => marker(m)))
      };
    } catch (_) {
      return null;
    }
  }

  // ---- the waveform, built a minute at a time ------------------------------------------------------------

  /**
   * Min / max of the mono mix in small buckets (about 50 a second: a two-hour recording is 360,000 of each,
   * under 3 MB), and the level of 0.5 s windows for the marker suggestions (Markers.suggestMarkers takes it as
   * its envelope). add() takes one decoded piece and the sample it starts at; pieces may come in any order.
   */
  function createWaveform(durationSec, sampleRate, options = {}) {
    const sr = Math.max(1, Number(sampleRate) || 48000);
    const spb = Math.max(1, Math.round(sr / (Number(options.bucketsPerSec) || 50)));
    const windowSec = Number(options.windowSec) || 0.5;
    const win = Math.max(1, Math.round(sr * windowSec));
    const totalSamples = Math.max(1, Math.ceil((Number(durationSec) || 0) * sr));
    const nBuckets = Math.ceil(totalSamples / spb) + 1;
    const nWindows = Math.ceil(totalSamples / win) + 1;
    const min = new Float32Array(nBuckets);
    const max = new Float32Array(nBuckets);
    const sums = new Float64Array(nWindows);
    const counts = new Uint32Array(nWindows);
    let decodedUntil = 0; // seconds: everything before it has been added

    return {
      sampleRate: sr,
      bucketsPerSec: sr / spb,
      windowSec,
      min,
      max,
      /** channels: Float32Arrays of one piece; startSample: where its first sample sits in the recording. */
      add(channels, startSample) {
        const chs = (channels || []).filter(Boolean);
        if (!chs.length) return;
        const n = Math.min(...chs.map((c) => c.length));
        const k = 1 / chs.length;
        const at = Math.max(0, Math.round(Number(startSample) || 0));
        for (let i = 0; i < n; i += 1) {
          const abs = at + i;
          if (abs >= totalSamples) break;
          let v = 0;
          for (let c = 0; c < chs.length; c += 1) v += chs[c][i];
          v *= k;
          const b = (abs / spb) | 0;
          if (v < min[b]) min[b] = v;
          if (v > max[b]) max[b] = v;
          const w = (abs / win) | 0;
          sums[w] += v * v;
          counts[w] += 1;
        }
        decodedUntil = Math.max(decodedUntil, Math.min(totalSamples, at + n) / sr);
      },
      decodedUntil: () => decodedUntil,
      /** min / max over [t0, t1) seconds, or null where nothing is decoded yet. */
      range(t0, t1) {
        const b0 = Math.max(0, Math.floor((t0 * sr) / spb));
        const b1 = Math.min(nBuckets, Math.max(b0 + 1, Math.ceil((t1 * sr) / spb)));
        if (b0 >= nBuckets || t0 >= decodedUntil) return null;
        let lo = 0;
        let hi = 0;
        for (let b = b0; b < b1; b += 1) {
          if (min[b] < lo) lo = min[b];
          if (max[b] > hi) hi = max[b];
        }
        return { min: lo, max: hi };
      },
      /** The level of each 0.5 s window in dBFS (RMS), as Markers.levelEnvelope gives it. */
      envelope() {
        const used = Math.ceil((decodedUntil * sr) / win);
        const out = new Float32Array(Math.min(nWindows, used));
        for (let w = 0; w < out.length; w += 1) {
          const ms = counts[w] ? sums[w] / counts[w] : 0;
          out[w] = ms > 1e-12 ? 10 * Math.log10(ms) : SILENT_DB;
        }
        return out;
      }
    };
  }

  return {
    GENERIC_SINGER,
    formatClock,
    parseClock,
    nextPlanItem,
    addMarker,
    updateMarker,
    moveMarker,
    removeMarker,
    assignMarker,
    neighbour,
    sortMarkers,
    fromTimestamps,
    toTimestamps,
    toCheckRows,
    reviewMarkers,
    storageKeyFor,
    serializeDraft,
    parseDraft,
    createWaveform
  };
});
