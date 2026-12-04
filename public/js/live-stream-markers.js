/**
 * Bhajan markers on a session's recording: suggestions from the recording itself, and checks before publishing.
 *
 * Between two bhajans the music stops (harmonium, tabla): the quiet stretches of the final edited recording
 * mark where one bhajan ends and the next begins. The session's plan says how many bhajans there were and in
 * which order, so each piece of music between two gaps is given the next planned bhajan. The result is a
 * starting point the user confirms ("suggested" until then).
 *
 * DOM-free; works on plain Float32Arrays, or on a level envelope built piece by piece (the Publish section
 * decodes a long MP3 a minute at a time). Tested in tests/studioMarkers.test.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStreamMarkers = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const SILENT_DB = -120;

  /**
   * Level per window in dBFS (RMS), e.g. 0.5 s windows: 14,400 numbers for a two-hour stem. scale: for 16-bit
   * stem data (1 / 32768); 1 for float samples.
   */
  function levelEnvelope(samples, sampleRate, windowSec = 0.5, scale = 1) {
    const sr = Number(sampleRate) || 48000;
    const win = Math.max(1, Math.round(sr * windowSec));
    const n = samples ? samples.length : 0;
    const out = new Float32Array(Math.ceil(n / win));
    for (let w = 0, start = 0; start < n; w += 1, start += win) {
      const end = Math.min(n, start + win);
      let sum = 0;
      for (let i = start; i < end; i += 1) sum += samples[i] * samples[i];
      const ms = (sum * scale * scale) / (end - start);
      out[w] = ms > 1e-12 ? 10 * Math.log10(ms) : SILENT_DB;
    }
    return out;
  }

  function percentile(values, p) {
    const sorted = Array.from(values).filter((v) => v > SILENT_DB).sort((a, b) => a - b);
    if (!sorted.length) return SILENT_DB;
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))];
  }

  /**
   * Quiet stretches of a level envelope: windows more than `dropDb` below the programme's typical level
   * (its `refPercentile` level) for at least `minGapSec`. -> [{ startSec, endSec, depthDb }]
   */
  function findGaps(env, options = {}) {
    const windowSec = Number(options.windowSec) || 0.5;
    const minGapSec = options.minGapSec == null ? 3 : Number(options.minGapSec);
    const ref = percentile(env, options.refPercentile == null ? 0.75 : options.refPercentile);
    const limit = ref - (options.dropDb == null ? 18 : Number(options.dropDb));
    const gaps = [];
    let start = -1;
    let deepest = 0;
    for (let w = 0; w <= env.length; w += 1) {
      const quiet = w < env.length && env[w] < limit;
      if (quiet) {
        if (start < 0) {
          start = w;
          deepest = env[w];
        } else {
          deepest = Math.min(deepest, env[w]);
        }
      } else if (start >= 0) {
        if ((w - start) * windowSec >= minGapSec) {
          gaps.push({ startSec: start * windowSec, endSec: w * windowSec, depthDb: Math.round((ref - deepest) * 10) / 10 });
        }
        start = -1;
      }
    }
    return { gaps, refDb: ref, limitDb: limit };
  }

  /**
   * Suggested markers for the session plan. options: { envelope: levelEnvelope(...) of the recording, or
   * instruments: Float32Array (CH2) / vocals: Float32Array (CH1, used only when there is no instruments
   * channel), sampleRate, durationSec (required with an envelope alone), plan: [{ id, title, singer_name,
   * deity }], windowSec (0.5, the envelope's), minGapSec (3), minBhajanSec (60), preRollSec (0.5) }
   * -> { markers, segments, gaps, unassignedPlan, mergedSegments }
   */
  function suggestMarkers(options = {}) {
    const sr = Number(options.sampleRate) || 48000;
    const windowSec = Number(options.windowSec) || 0.5;
    const useInstruments = Boolean(options.instruments && options.instruments.length);
    const source = useInstruments ? options.instruments : options.vocals;
    const scale = Number(useInstruments ? options.instrumentsScale : options.vocalsScale) || 1;
    const given = options.envelope && options.envelope.length ? options.envelope : null;
    const durationSec = Number(options.durationSec) || (source ? source.length / sr : given ? given.length * windowSec : 0);
    const plan = Array.isArray(options.plan) ? options.plan : [];
    const minBhajanSec = options.minBhajanSec == null ? 60 : Number(options.minBhajanSec);
    const preRoll = options.preRollSec == null ? 0.5 : Number(options.preRollSec);
    if (!given && (!source || !source.length)) return { markers: [], segments: [], gaps: [], unassignedPlan: plan.slice(), mergedSegments: 0 };

    const env = given || levelEnvelope(source, sr, windowSec, scale);
    const { gaps } = findGaps(env, { windowSec, minGapSec: options.minGapSec, dropDb: options.dropDb });

    // Music between the gaps.
    let segments = [];
    let cursor = 0;
    gaps.forEach((g) => {
      if (g.startSec > cursor) segments.push({ startSec: cursor, endSec: g.startSec, gapAfter: g });
      cursor = g.endSec;
    });
    if (durationSec > cursor) segments.push({ startSec: cursor, endSec: durationSec, gapAfter: null });
    segments = segments.filter((s) => s.endSec - s.startSec >= Math.min(5, minBhajanSec));

    // A burst shorter than a bhajan (tuning up, an announcement with harmonium) joins the music it is closest to.
    let merged = 0;
    const join = (i) => {
      // joins segments i and i + 1
      segments.splice(i, 2, { startSec: segments[i].startSec, endSec: segments[i + 1].endSec, gapAfter: segments[i + 1].gapAfter });
      merged += 1;
    };
    for (let guard = 0; guard < 10000; guard += 1) {
      const idx = segments.findIndex((s) => s.endSec - s.startSec < minBhajanSec);
      if (idx < 0 || segments.length < 2) break;
      if (idx === 0) join(0);
      else if (idx === segments.length - 1) join(idx - 1);
      else {
        const before = segments[idx].startSec - segments[idx - 1].endSec;
        const after = segments[idx + 1].startSec - segments[idx].endSec;
        join(before <= after ? idx - 1 : idx);
      }
    }
    // More pieces of music than planned bhajans: join across the weakest gaps (shortest x shallowest).
    if (plan.length > 0) {
      while (segments.length > plan.length) {
        let weakest = 0;
        let score = Infinity;
        for (let i = 0; i < segments.length - 1; i += 1) {
          const g = segments[i].gapAfter;
          const s = g ? (g.endSec - g.startSec) * Math.max(1, g.depthDb) : 0;
          if (s < score) {
            score = s;
            weakest = i;
          }
        }
        join(weakest);
      }
    }

    const markers = segments.map((s, i) => {
      const p = plan[i] || null;
      const g = i > 0 ? segments[i - 1].gapAfter : null;
      const confidence = !g ? (i === 0 ? 0.6 : 0.3) : Math.min(1, (g.depthDb / 30) * Math.min(1, (g.endSec - g.startSec) / 4));
      return {
        submission_id: p ? p.id || null : null,
        bhajan_title: p ? String(p.title || p.bhajan_title || `Bhajan ${i + 1}`) : `Bhajan ${i + 1}`,
        singer_name: p ? String(p.singer_name || "Samiti Singer") : "Samiti Singer",
        deity: p ? String(p.deity || "") : "",
        start_seconds: Math.max(0, Math.round((s.startSec - preRoll) * 100) / 100),
        end_seconds: Math.min(durationSec, Math.round((s.endSec + preRoll) * 100) / 100),
        suggested: true,
        confidence: Math.round(confidence * 100) / 100
      };
    });
    return {
      markers,
      segments: segments.map((s) => ({ startSec: s.startSec, endSec: s.endSec })),
      gaps,
      unassignedPlan: plan.slice(markers.length),
      mergedSegments: merged
    };
  }

  const norm = (v) => String(v || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

  /**
   * Problems a listener would notice, before publishing: { ok, issues: [{ type, message, markerIndex? }] }.
   * Types: none, outside, duplicate, missing, unlinked, order, overlap, suggested, end. Only "outside" makes
   * ok false: the rest are worth a look but may be intended (a bhajan sung twice, one not sung).
   */
  function checkMarkers(markers, options = {}) {
    const list = Array.isArray(markers) ? markers.slice().sort((a, b) => Number(a.start_seconds) - Number(b.start_seconds)) : [];
    const plan = Array.isArray(options.plan) ? options.plan : [];
    const durationSec = Number(options.durationSec) || 0;
    const issues = [];
    if (!list.length) {
      issues.push({ type: "none", message: "No bhajan markers: listeners will not be able to jump to a bhajan." });
      return { ok: true, issues };
    }
    const label = (m) => `"${m.bhajan_title || "Untitled"}" (${formatTime(m.start_seconds)})`;
    list.forEach((m, i) => {
      const s = Number(m.start_seconds);
      if (!Number.isFinite(s) || s < 0 || (durationSec > 0 && s >= durationSec)) {
        issues.push({ type: "outside", message: `${label(m)} starts outside the audio.`, markerIndex: i });
      }
      if (m.end_seconds != null && Number(m.end_seconds) <= s) {
        issues.push({ type: "end", message: `${label(m)} ends before it starts.`, markerIndex: i });
      }
      if (i > 0 && list[i - 1].end_seconds != null && Number(list[i - 1].end_seconds) > s + 0.5) {
        issues.push({ type: "overlap", message: `${label(list[i - 1])} overlaps ${label(m)}.`, markerIndex: i });
      }
      if (m.suggested) issues.push({ type: "suggested", message: `${label(m)} is a suggestion: check where it starts.`, markerIndex: i });
    });
    const byId = new Map();
    list.forEach((m, i) => {
      if (!m.submission_id) return;
      const k = String(m.submission_id);
      if (byId.has(k)) issues.push({ type: "duplicate", message: `${label(m)} is marked twice.`, markerIndex: i });
      else byId.set(k, i);
    });
    if (plan.length) {
      const planIds = new Set(plan.map((p) => String(p.id)));
      const planTitles = new Set(plan.map((p) => norm(p.title)));
      list.forEach((m, i) => {
        const linked = m.submission_id && planIds.has(String(m.submission_id));
        if (!linked && !planTitles.has(norm(m.bhajan_title))) {
          issues.push({ type: "unlinked", message: `${label(m)} is not in that day's plan.`, markerIndex: i });
        }
      });
      plan.forEach((p) => {
        const found = list.some((m) => (m.submission_id && String(m.submission_id) === String(p.id)) || norm(m.bhajan_title) === norm(p.title));
        if (!found) issues.push({ type: "missing", message: `"${p.title}" from the plan has no marker.` });
      });
      // In the plan's order? Compare the plan positions of the linked markers.
      const pos = new Map(plan.map((p, i) => [String(p.id), i]));
      let last = -1;
      let outOfOrder = false;
      list.forEach((m) => {
        const at = m.submission_id != null ? pos.get(String(m.submission_id)) : undefined;
        if (at == null) return;
        if (at < last) outOfOrder = true;
        last = Math.max(last, at);
      });
      if (outOfOrder) issues.push({ type: "order", message: "The markers are not in the plan's order (fine if the bhajans were sung in another order)." });
    }
    return { ok: !issues.some((x) => x.type === "outside"), issues };
  }

  /**
   * End times where none were set: up to the next marker, or to the start of the quiet stretch before it
   * when `gaps` are given (so a jump to a bhajan does not play the announcement after it).
   */
  function fillEndTimes(markers, durationSec, gaps) {
    const list = markers.map((m) => Object.assign({}, m)).sort((a, b) => a.start_seconds - b.start_seconds);
    list.forEach((m, i) => {
      if (m.end_seconds != null) return;
      const next = i + 1 < list.length ? Number(list[i + 1].start_seconds) : Number(durationSec) || null;
      if (next == null) return;
      let end = next;
      if (Array.isArray(gaps)) {
        const g = gaps.find((x) => x.startSec > Number(m.start_seconds) && x.endSec <= next + 1);
        if (g) end = Math.min(next, g.startSec + 0.5);
      }
      m.end_seconds = Math.round(end * 100) / 100;
    });
    return list;
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
  }

  return { levelEnvelope, findGaps, suggestMarkers, checkMarkers, fillEndTimes, formatTime };
});
