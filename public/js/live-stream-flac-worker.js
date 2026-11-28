/* Web Worker: the DAW's FLAC export, off the page's thread. The codec is public/js/live-stream-flac.js.
 *   in  { type: "init", sampleRate, channels, bitsPerSample, totalSamples, tags, seekPoints, verify }
 *       -> { type: "header", bytes, streamInfoOffset, seekTableOffset }
 *   in  { type: "encode", channels: [Int32Array, ...] } -> { type: "data", bytes } (when any), then { type: "encoded" }
 *   in  { type: "finish" } -> { type: "done", bytes, streamInfoBlock, seekTableBlock, md5Hex, totalSamples, frames, audioBytes }
 *   any failure -> { type: "error", message }
 */
importScripts("/js/live-stream-flac.js?v=1.0");

let encoder = null;

self.onmessage = function (event) {
  const msg = event.data;
  if (!msg || !msg.type) return;
  try {
    if (msg.type === "init") {
      encoder = self.LiveStreamFlac.createEncoder({
        sampleRate: msg.sampleRate,
        channels: msg.channels,
        bitsPerSample: msg.bitsPerSample,
        totalSamples: msg.totalSamples,
        blockSize: msg.blockSize,
        maxLpcOrder: msg.maxLpcOrder,
        tags: msg.tags,
        seekPoints: msg.seekPoints,
        verify: msg.verify
      });
      const bytes = encoder.headerBytes();
      self.postMessage(
        { type: "header", bytes, streamInfoOffset: encoder.streamInfoOffset, seekTableOffset: encoder.seekTableOffset },
        [bytes.buffer]
      );
    } else if (msg.type === "encode") {
      if (!encoder) throw new Error("FLAC worker: encode before init");
      const bytes = encoder.push(msg.channels);
      if (bytes.length > 0) self.postMessage({ type: "data", bytes }, [bytes.buffer]);
      self.postMessage({ type: "encoded" }); // the page paces itself on these
    } else if (msg.type === "finish") {
      if (!encoder) throw new Error("FLAC worker: finish before init");
      const r = encoder.finish();
      encoder = null;
      const transfer = [r.bytes.buffer, r.streamInfoBlock.buffer];
      if (r.seekTableBlock) transfer.push(r.seekTableBlock.buffer);
      self.postMessage(
        {
          type: "done",
          bytes: r.bytes,
          streamInfoBlock: r.streamInfoBlock,
          seekTableBlock: r.seekTableBlock,
          md5Hex: r.md5Hex,
          totalSamples: r.totalSamples,
          frames: r.frames,
          audioBytes: r.audioBytes
        },
        transfer
      );
    }
  } catch (err) {
    encoder = null; // a failed encoder is not used again
    self.postMessage({ type: "error", message: (err && err.message) || String(err) });
  }
};
