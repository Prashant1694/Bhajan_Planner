/**
 * DAW export encoding (DOM-free). MP3 runs in the LAME encoder worker; WAV encoding lives in
 * live-stream-wav-utils.js. Phase 7 adds FLAC / Opus / AAC here. Unit-tested with a fake worker
 * (tests/studioExport.test.js).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStudioExport = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const MP3_BLOCK_FRAMES = 11520; // 10 MPEG frames per post keeps the UI responsive

  // Plain (undithered) float -> 16-bit conversion, used when no dithering converter is supplied.
  function floatToInt16(slice) {
    const out = new Int16Array(slice.length);
    for (let j = 0; j < slice.length; j++) {
      const v = Math.max(-1, Math.min(1, slice[j]));
      out[j] = v < 0 ? (v * 32768) | 0 : (v * 32767) | 0;
    }
    return out;
  }

  /**
   * Encodes stereo float PCM to MP3. Returns the encoded chunks (Uint8Array[]) in order.
   * opts: { sampleRate, kbps, toInt16(float32) (e.g. TPDF-dithered), onProgress(0..1),
   *         WorkerImpl, workerUrl, yieldFn }
   * The worker is always terminated, also when encoding fails.
   */
  async function encodeMp3(left, right, opts = {}) {
    const WorkerImpl = opts.WorkerImpl || (typeof Worker === "function" ? Worker : null);
    if (!WorkerImpl) throw new Error("MP3 export needs Web Worker support.");
    const toInt16 = typeof opts.toInt16 === "function" ? opts.toInt16 : floatToInt16;
    const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : () => { };
    const yieldFn = opts.yieldFn || (() => new Promise((r) => setTimeout(r, 0)));
    const rightCh = right || left;
    const worker = new WorkerImpl(opts.workerUrl || "/js/live-stream-encoder-worker.js?v=1.0");
    const chunks = [];
    try {
      await new Promise((resolve, reject) => {
        worker.onerror = (ev) => reject(new Error((ev && ev.message) || "MP3 encoder failed."));
        worker.onmessage = (ev) => {
          const msg = ev.data;
          if (!msg) return;
          if (msg.type === "chunk" && msg.buffer) chunks.push(new Uint8Array(msg.buffer));
          else if (msg.type === "flushed") resolve();
        };
        worker.postMessage({ type: "init", channels: 2, sampleRate: Number(opts.sampleRate) || 48000, kbps: Number(opts.kbps) || 320 });
        (async () => {
          for (let offset = 0; offset < left.length; offset += MP3_BLOCK_FRAMES) {
            const end = Math.min(left.length, offset + MP3_BLOCK_FRAMES);
            const l = toInt16(left.subarray(offset, end));
            const r = toInt16(rightCh.subarray(offset, end));
            worker.postMessage({ type: "encode", left: l, right: r }, [l.buffer, r.buffer]);
            onProgress(end / left.length);
            await yieldFn();
          }
          worker.postMessage({ type: "flush" });
        })().catch(reject);
      });
    } finally {
      try {
        worker.terminate();
      } catch (_) { }
    }
    return chunks;
  }

  function exportFileName({ sessionDate, format, kbps, bitDepth }) {
    const date = sessionDate || "session";
    if (format === "wav") return `${date}_Master_${bitDepth || 24}bit.wav`;
    return `${date}_Edited_${kbps || 320}k.mp3`;
  }

  return { MP3_BLOCK_FRAMES, floatToInt16, encodeMp3, exportFileName };
});
