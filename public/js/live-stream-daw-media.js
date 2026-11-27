/**
 * DAW media helpers (DOM-free): WAV decoding fallback, waveform peaks, the multi-resolution waveform
 * pyramid and PCM chunk concatenation. Moved from live-stream-daw-ui.js; unit-tested in
 * tests/studioDawMedia.test.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.LiveStudioDawMedia = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  function decodeWavFallback(arrayBuf, ctx) {
    if (!arrayBuf || arrayBuf.byteLength < 44) return null;
    const view = new DataView(arrayBuf);
    const riff = String.fromCharCode(
      view.getUint8(0),
      view.getUint8(1),
      view.getUint8(2),
      view.getUint8(3)
    );
    const wave = String.fromCharCode(
      view.getUint8(8),
      view.getUint8(9),
      view.getUint8(10),
      view.getUint8(11)
    );
    if (riff !== "RIFF" || wave !== "WAVE") return null;

    let offset = 12;
    let audioFormat = 1;
    let numChannels = 1;
    let sampleRate = 48000;
    let bitsPerSample = 24;
    let dataOffset = -1;
    let dataSize = 0;

    while (offset + 8 <= arrayBuf.byteLength) {
      const id = String.fromCharCode(
        view.getUint8(offset),
        view.getUint8(offset + 1),
        view.getUint8(offset + 2),
        view.getUint8(offset + 3)
      );
      const chunkSize = view.getUint32(offset + 4, true);
      if (id === "fmt ") {
        audioFormat = view.getUint16(offset + 8, true);
        numChannels = view.getUint16(offset + 10, true);
        sampleRate = view.getUint32(offset + 12, true);
        bitsPerSample = view.getUint16(offset + 22, true);
      } else if (id === "data") {
        dataOffset = offset + 8;
        dataSize = Math.min(chunkSize || arrayBuf.byteLength - dataOffset, arrayBuf.byteLength - dataOffset);
        break;
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }

    if (dataOffset < 0 || dataSize <= 0) return null;
    const bytesPerSample = bitsPerSample / 8;
    const frameCount = Math.floor(dataSize / (bytesPerSample * numChannels));
    if (frameCount <= 0) return null;

    const audioBuf = ctx.createBuffer(numChannels, frameCount, sampleRate);
    let pos = dataOffset;
    const channels = Array.from({ length: numChannels }, (_, c) => audioBuf.getChannelData(c));
    for (let i = 0; i < frameCount; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        let sample = 0;
        if (audioFormat === 3 && bitsPerSample === 32) {
          sample = view.getFloat32(pos, true);
        } else if (bitsPerSample === 24) {
          const b0 = view.getUint8(pos);
          const b1 = view.getUint8(pos + 1);
          const b2 = view.getUint8(pos + 2);
          let raw = b0 | (b1 << 8) | (b2 << 16);
          if (raw & 0x800000) raw |= ~0xffffff;
          sample = raw / 8388608;
        } else if (bitsPerSample === 16) {
          sample = view.getInt16(pos, true) / 32768;
        }
        channels[ch][i] = sample;
        pos += bytesPerSample;
      }
    }
    return audioBuf;
  }

  function extractPeaks(floatArray, buckets = 4800) {
    const len = floatArray ? floatArray.length : 0;
    const actualBuckets = Math.min(buckets, Math.max(200, len));
    const minArr = new Float32Array(actualBuckets);
    const maxArr = new Float32Array(actualBuckets);
    if (len === 0) return { min: minArr, max: maxArr };

    const blockSize = len / actualBuckets;
    for (let b = 0; b < actualBuckets; b++) {
      const start = Math.floor(b * blockSize);
      const end = Math.min(len, Math.floor((b + 1) * blockSize));
      let minV = 1;
      let maxV = -1;
      const step = Math.max(1, Math.floor((end - start) / 64));
      for (let i = start; i < end; i += step) {
        const v = floatArray[i];
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      if (minV > maxV) {
        minV = 0;
        maxV = 0;
      }
      minArr[b] = minV;
      maxArr[b] = maxV;
    }
    return { min: minArr, max: maxArr };
  }

  function buildWaveformPyramid(floatArray) {
    const len = floatArray ? floatArray.length : 0;
    if (len === 0) {
      const empty = { min: new Float32Array(0), max: new Float32Array(0) };
      return { coarse: empty, medium: empty, fine: empty };
    }
    return {
      coarse: extractPeaks(floatArray, 1200),
      medium: extractPeaks(floatArray, 4800),
      fine: extractPeaks(floatArray, 24000)
    };
  }

  // zoomLevel: the DAW timeline zoom (UI state), passed in by the caller.
  function pickPyramidTier(pyramid, fallbackPeaks, pxWidth, zoomLevel) {
    if (!pyramid) return fallbackPeaks;
    if (zoomLevel >= 4 || pxWidth > 2200) return pyramid.fine || pyramid.medium || fallbackPeaks;
    if (zoomLevel >= 1.8 || pxWidth > 1000) return pyramid.medium || pyramid.coarse || fallbackPeaks;
    return pyramid.coarse || pyramid.medium || fallbackPeaks;
  }

  function concatFloat32Chunks(chunks, totalFrames) {
    const out = new Float32Array(totalFrames);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], offset);
      offset += chunks[i].length;
    }
    return out;
  }

  return {
    decodeWavFallback,
    extractPeaks,
    buildWaveformPyramid,
    pickPyramidTier,
    concatFloat32Chunks
  };
});
