/**
 * The quality gate between a render and the Upload button: what listeners will hear, checked. For a lossy
 * file (MP3, AAC, Opus) the numbers come from the file decoded again, because encoders add peaks the master
 * did not have (a master at -1 dBTP can decode above 0 dBFS and clip on a phone).
 *
 * evaluate(input) -> { pass, checks: [{ id, label, status: "pass" | "warn" | "fail", detail, fix? }],
 * failures, warnings, summary }. A failing check does not block the upload by itself: the studio asks first.
 * DOM-free; tested in tests/studioQualityGate.test.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStreamQualityGate = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const fmtDb = (v, unit) => (Number.isFinite(v) ? `${v.toFixed(1)} ${unit}` : `-inf ${unit}`);
  const finite = (v) => Number.isFinite(Number(v));

  /**
   * The ceiling to render with so the decoded file stays under `ceilingDb`: the overshoot the encoder added,
   * taken off the ceiling, plus a little room. Rounded down to 0.5 dB.
   */
  function suggestedCeiling(ceilingDb, decodedTruePeakDb) {
    const over = Number(decodedTruePeakDb) - Number(ceilingDb);
    const next = Number(ceilingDb) - Math.max(0.5, over + 0.3);
    return Math.floor(next * 2) / 2;
  }

  /**
   * input: {
   *   format: { id, label, lossy },
   *   targetLufs (null: no loudness target), toleranceLu (1), ceilingDb (-1), gainCapped (the loudness was held
   *     back to protect the dynamics),
   *   master: { integratedLufs, truePeakDb, samplePeakDb, durationSec } (the render before encoding),
   *   decoded: { integratedLufs, truePeakDb, samplePeakDb, clippedSamples, durationSec } | null (the file decoded),
   *   lossless: { verified, detail } | null (FLAC decoded and compared, WAV header checked),
   *   expectedDurationSec, dropouts: [{ atSec, durationSec }], stems: { ok, bitExact, problems } | null,
   *   markerCheck: LiveStreamMarkers.checkMarkers(...) result | null
   * }
   */
  function evaluate(input = {}) {
    const checks = [];
    const add = (id, label, status, detail, fix) => checks.push(Object.assign({ id, label, status, detail }, fix ? { fix } : {}));
    const fmt = input.format || {};
    const lossy = Boolean(fmt.lossy);
    const master = input.master || {};
    const decoded = input.decoded || null;
    const heard = decoded || master;
    const ceiling = finite(input.ceilingDb) ? Number(input.ceilingDb) : -1;
    const tol = finite(input.toleranceLu) ? Number(input.toleranceLu) : 1;
    const lufs = Number(heard.integratedLufs);

    // Loudness
    if (!Number.isFinite(lufs) || lufs < -40) {
      add("loudness", "Loudness", "fail", `The file is nearly silent (${fmtDb(lufs, "LUFS")}).`, "Check that the tracks are not muted and the stems loaded.");
    } else if (input.targetLufs != null && finite(input.targetLufs)) {
      const target = Number(input.targetLufs);
      const off = lufs - target;
      const detail = `${fmtDb(lufs, "LUFS")} (target ${target.toFixed(0)} LUFS, within ${tol} LU)`;
      if (Math.abs(off) <= tol) add("loudness", "Loudness", "pass", detail);
      else if (off < 0 && input.gainCapped) add("loudness", "Loudness", "warn", `${detail}: held back to protect the dynamics.`, "Turn off Protect Dynamics to reach the target (more limiting).");
      else if (Math.abs(off) <= 2 * tol) add("loudness", "Loudness", "warn", detail);
      else add("loudness", "Loudness", "fail", detail, "Render again; check the master chain for gain after the loudness stage.");
    } else {
      add("loudness", "Loudness", "pass", `${fmtDb(lufs, "LUFS")} (no target: the mix's own level)`);
    }

    // True peak, of what will be played back
    const tp = Number(heard.truePeakDb);
    const where = lossy && decoded ? "after decoding" : "of the master";
    if (!Number.isFinite(tp)) {
      add("truePeak", "True peak", "pass", "No peaks (silent file).");
    } else if (tp <= ceiling + 0.1) {
      add("truePeak", "True peak", "pass", `${fmtDb(tp, "dBTP")} ${where} (ceiling ${ceiling.toFixed(1)} dBTP)`);
    } else if (tp < -0.1) {
      add("truePeak", "True peak", "warn", `${fmtDb(tp, "dBTP")} ${where}, over the ${ceiling.toFixed(1)} dBTP ceiling but below full scale.`,
        lossy ? `Render with the ceiling at ${suggestedCeiling(ceiling, tp).toFixed(1)} dBTP, or choose a higher bitrate.` : undefined);
    } else {
      add("truePeak", "True peak", "fail", `${fmtDb(tp, "dBTP")} ${where}: it will clip when played back.`,
        lossy ? `Render with the ceiling at ${suggestedCeiling(ceiling, tp).toFixed(1)} dBTP, or choose a higher bitrate.` : "Render again with the true-peak limiter on.");
    }

    // Clipped samples (full-scale runs in the decoded file, or a master sample at full scale)
    const clipped = Number(heard.clippedSamples) || 0;
    const sp = Number(heard.samplePeakDb);
    if (clipped > 0) {
      add("clipping", "Clipping", "fail", `${clipped} sample${clipped === 1 ? "" : "s"} at full scale ${where}.`, lossy ? `Render with the ceiling at ${suggestedCeiling(ceiling, Number.isFinite(tp) ? tp : 0).toFixed(1)} dBTP.` : undefined);
    } else if (Number.isFinite(sp) && sp >= -0.001) {
      add("clipping", "Clipping", "fail", `Sample peak ${fmtDb(sp, "dBFS")} ${where}.`);
    } else {
      add("clipping", "Clipping", "pass", "No clipped samples.");
    }

    // The file itself
    if (input.lossless) {
      if (input.lossless.verified) add("file", "File check", "pass", input.lossless.detail || "Decoded again and identical to the master.");
      else add("file", "File check", "fail", input.lossless.detail || "The file did not decode back to the master.", "Render again.");
    } else if (lossy && !decoded) {
      add("file", "File check", "warn", "The encoded file could not be decoded again to check it in this browser.");
    } else if (lossy) {
      add("file", "File check", "pass", "Decoded again for these checks.");
    }

    // Length
    const expected = Number(input.expectedDurationSec);
    const got = Number((decoded && decoded.durationSec) || master.durationSec);
    if (finite(expected) && expected > 0 && finite(got)) {
      const slack = lossy ? 0.25 : 0.05;
      const diff = got - expected;
      if (Math.abs(diff) <= slack) add("duration", "Length", "pass", `${got.toFixed(2)} s, as the timeline.`);
      else add("duration", "Length", "fail", `${got.toFixed(2)} s; the timeline is ${expected.toFixed(2)} s (${diff > 0 ? "+" : ""}${diff.toFixed(2)} s).`, "Render again.");
    }

    // Dropouts: digital silence inside the programme
    const drops = Array.isArray(input.dropouts) ? input.dropouts : [];
    if (drops.length) {
      const list = drops.slice(0, 3).map((d) => `${formatTime(d.atSec)} (${Math.round(d.durationSec * 1000)} ms)`).join(", ");
      add("dropouts", "Dropouts", "warn", `${drops.length} stretch${drops.length === 1 ? "" : "es"} of digital silence inside the audio: ${list}${drops.length > 3 ? ", ..." : ""}.`, "Listen at those points; a cut or a muted clip can cause them.");
    } else if (input.dropouts) {
      add("dropouts", "Dropouts", "pass", "No digital silence inside the audio.");
    }

    // Source stems
    if (input.stems) {
      if (input.stems.ok) add("stems", "Stems", "pass", input.stems.bitExact ? "Verified, bit-exact from the interface." : "Verified.");
      else add("stems", "Stems", "warn", (input.stems.problems && input.stems.problems[0]) || "The stem check found a problem.");
    } else if (input.stems === null) {
      add("stems", "Stems", "warn", "The stems of this session were not verified.");
    }

    // Markers
    const mc = input.markerCheck;
    if (mc) {
      const blocking = (mc.issues || []).filter((x) => x.type === "outside");
      const notes = (mc.issues || []).filter((x) => x.type !== "outside");
      if (blocking.length) add("markers", "Bhajan markers", "fail", blocking.map((x) => x.message).join(" "), "Move or delete those markers.");
      else if (notes.length) add("markers", "Bhajan markers", "warn", notes.slice(0, 4).map((x) => x.message).join(" ") + (notes.length > 4 ? ` (${notes.length - 4} more)` : ""));
      else add("markers", "Bhajan markers", "pass", "Every planned bhajan is marked once, in order.");
    }

    const failures = checks.filter((c) => c.status === "fail");
    const warnings = checks.filter((c) => c.status === "warn");
    const summary = failures.length
      ? `${failures.length} check${failures.length === 1 ? "" : "s"} failed: ${failures.map((c) => c.label.toLowerCase()).join(", ")}.`
      : warnings.length
        ? `Passed with ${warnings.length} note${warnings.length === 1 ? "" : "s"}.`
        : "All checks passed.";
    return { pass: failures.length === 0, checks, failures, warnings, summary };
  }

  /**
   * Digital silence inside a programme (exact zeros on both channels for at least `minMs`), not counting the
   * start and end. A streaming detector: push(left, right) per block; result() -> [{ atSec, durationSec }].
   */
  function createDropoutDetector(sampleRate, options = {}) {
    const sr = Number(sampleRate) || 48000;
    const minFrames = Math.round(((options.minMs == null ? 20 : Number(options.minMs)) / 1000) * sr);
    const maxReports = options.maxReports == null ? 100 : Number(options.maxReports);
    let frame = 0;
    let heardSound = false;
    let runStart = -1;
    const found = [];
    return {
      push(left, right) {
        const n = left.length;
        for (let i = 0; i < n; i += 1) {
          const silent = left[i] === 0 && (!right || right[i] === 0);
          if (silent) {
            if (runStart < 0 && heardSound) runStart = frame + i;
          } else {
            if (runStart >= 0 && frame + i - runStart >= minFrames && found.length < maxReports) {
              found.push({ atSec: runStart / sr, durationSec: (frame + i - runStart) / sr });
            }
            runStart = -1;
            heardSound = true;
          }
        }
        frame += n;
      },
      result() {
        return found.slice(); // a run still open at the end is the tail, not a dropout
      }
    };
  }

  /** Counts samples at (or beyond) full scale: a decoded file that clips. */
  function createClipCounter(options = {}) {
    const limit = options.limit == null ? 0.99997 : Number(options.limit); // a 16-bit decoder's 32767/32768
    let count = 0;
    let peak = 0;
    return {
      push(left, right) {
        for (let i = 0; i < left.length; i += 1) {
          const a = Math.abs(left[i]);
          const b = right ? Math.abs(right[i]) : 0;
          const m = a > b ? a : b;
          if (m > peak) peak = m;
          if (m >= limit) count += 1;
        }
      },
      result: () => ({ clippedSamples: count, samplePeakDb: peak > 0 ? 20 * Math.log10(peak) : -Infinity })
    };
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
  }

  return { evaluate, suggestedCeiling, createDropoutDetector, createClipCounter };
});
