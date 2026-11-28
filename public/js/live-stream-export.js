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

  /**
   * MP3 encoding fed piece by piece (a long export is rendered in pieces and never held whole).
   * push(left, right) converts and posts the audio, waiting while the encoder is more than ~15 s behind, so
   * the queue stays small; finish() returns the encoded chunks (Uint8Array[]); abort() drops everything.
   * opts as encodeMp3.
   */
  function createMp3Stream(opts = {}) {
    const WorkerImpl = opts.WorkerImpl || (typeof Worker === "function" ? Worker : null);
    if (!WorkerImpl) throw new Error("MP3 export needs Web Worker support.");
    const toInt16 = typeof opts.toInt16 === "function" ? opts.toInt16 : floatToInt16;
    // With onChunk the encoded bytes are handed over as they come (to be written to disk) instead of kept.
    const onChunk = typeof opts.onChunk === "function" ? opts.onChunk : null;
    const sampleRate = Number(opts.sampleRate) || 48000;
    const maxInFlight = Math.max(4, Math.ceil((sampleRate * 15) / MP3_BLOCK_FRAMES));
    const worker = new WorkerImpl(opts.workerUrl || "/js/live-stream-encoder-worker.js?v=1.1");
    const chunks = [];
    let posted = 0;
    let acked = 0;
    let failed = null;
    let wake = null;
    let flushed = null;
    let done = false;
    const kick = () => {
      const w = wake;
      wake = null;
      if (w) w();
    };
    worker.onerror = (ev) => {
      failed = new Error((ev && ev.message) || "MP3 encoder failed.");
      kick();
      if (flushed) flushed.reject(failed);
    };
    worker.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === "chunk" && msg.buffer) {
        const bytes = new Uint8Array(msg.buffer);
        if (onChunk) onChunk(bytes);
        else chunks.push(bytes);
      } else if (msg.type === "encoded") {
        acked += 1;
        if (posted - acked <= maxInFlight / 2) kick();
      } else if (msg.type === "flushed" && flushed) flushed.resolve();
    };
    worker.postMessage({ type: "init", channels: 2, sampleRate, kbps: Number(opts.kbps) || 320, ack: true });
    const stop = () => {
      if (done) return;
      done = true;
      try {
        worker.terminate();
      } catch (_) { }
    };
    return {
      async push(left, right) {
        if (failed) throw failed;
        const rightCh = right || left;
        for (let offset = 0; offset < left.length; offset += MP3_BLOCK_FRAMES) {
          const end = Math.min(left.length, offset + MP3_BLOCK_FRAMES);
          const l = toInt16(left.subarray(offset, end));
          const r = toInt16(rightCh.subarray(offset, end));
          worker.postMessage({ type: "encode", left: l, right: r }, [l.buffer, r.buffer]);
          posted += 1;
        }
        // An encoder that never acknowledges (an old worker, a test double) is simply not paced.
        while (!failed && acked > 0 && posted - acked > maxInFlight) {
          await new Promise((resolve) => { wake = resolve; });
        }
        if (failed) throw failed;
      },
      async finish() {
        if (failed) throw failed;
        try {
          await new Promise((resolve, reject) => {
            flushed = { resolve, reject };
            worker.postMessage({ type: "flush" });
          });
        } finally {
          stop();
        }
        return chunks;
      },
      abort() {
        stop();
        chunks.length = 0;
      }
    };
  }

  function exportFileName({ sessionDate, format, kbps, bitDepth }) {
    const date = sessionDate || "session";
    if (format === "wav") return `${date}_Master_${bitDepth || 24}bit.wav`;
    return `${date}_Edited_${kbps || 320}k.mp3`;
  }

  return { MP3_BLOCK_FRAMES, floatToInt16, encodeMp3, createMp3Stream, exportFileName };
});
