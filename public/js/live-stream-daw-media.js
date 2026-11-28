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

  function fourcc(view, at) {
    return String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
  }

  /**
   * Decodes a PCM or float WAV slice by slice, straight into an AudioBuffer: the file itself is never held
   * in memory (a two-hour stem is a gigabyte, and decodeAudioData needs the whole file plus a copy of it).
   * `file` needs size and slice(a, b).arrayBuffer(): a File, or a bridge file read on demand.
   * Values are exactly k / 2^(bits-1), as decodeAudioData gives them. Returns null for anything else
   * (not RIFF/WAVE, compressed, or a sample rate other than the context's), so the caller can fall back.
   */
  /**
   * A mono stem held compactly. Every sample on the 16-bit grid (this laptop's USB codec is 16-bit; the
   * bridge stores its samples bit-exact in 24-bit files) is kept as a 16-bit integer: half the memory of
   * float32, and k / 32768 gives back exactly the float the DAW used before. Any other stem stays float32.
   * The mix engine, waveforms and analysis read `data` times `scale` directly. getChannelData() builds a
   * float copy (once) for the few paths that need a real channel; asAudioBuffer() makes a Web Audio buffer
   * for the old fallback graph.
   */
  class CompactPcm {
    constructor(data, scale, sampleRate) {
      this.compact = true;
      this.data = data;
      this.scale = scale;
      this.sampleRate = sampleRate;
      this.length = data.length;
      this.duration = data.length / sampleRate;
      this.numberOfChannels = 1;
      this.kind = data instanceof Int16Array ? "int16" : "float32";
      this._float = data instanceof Float32Array ? data : null;
    }

    getChannelData(channel) {
      if (channel) throw new RangeError("A stem has one channel.");
      if (!this._float) this._float = this.toFloat32(0, this.length);
      return this._float;
    }

    /** [start, end) as float32, without building the whole channel. */
    toFloat32(start = 0, end = this.length) {
      const a = Math.max(0, Math.min(this.length, Math.floor(start)));
      const b = Math.max(a, Math.min(this.length, Math.floor(end)));
      if (this.data instanceof Float32Array) return this.data.slice(a, b);
      const out = new Float32Array(b - a);
      const d = this.data;
      const s = this.scale;
      for (let i = a; i < b; i += 1) out[i - a] = d[i] * s;
      return out;
    }

    /** Bytes held (the compact data plus a float copy, if one was made). */
    get bytes() {
      return this.data.byteLength + (this._float && this._float !== this.data ? this._float.byteLength : 0);
    }

    /** A Web Audio AudioBuffer of the stem (built in slices, kept for later calls). */
    asAudioBuffer(makeBuffer) {
      if (this._audioBuffer) return this._audioBuffer;
      const buf = makeBuffer(1, this.length, this.sampleRate);
      const step = 1 << 20;
      for (let off = 0; off < this.length; off += step) buf.copyToChannel(this.toFloat32(off, Math.min(this.length, off + step)), 0, off);
      this._audioBuffer = buf;
      return buf;
    }
  }

  // RIFF / WAVE header: { fmt: { format, channels, sampleRate, bits }, dataOffset, dataSize } or null.
  async function readWavHead(file) {
    if (!file || !(file.size > 44) || typeof file.slice !== "function") return null;
    const head = new DataView(await file.slice(0, Math.min(file.size, 65536)).arrayBuffer());
    if (head.byteLength < 44 || fourcc(head, 0) !== "RIFF" || fourcc(head, 8) !== "WAVE") return null;
    let off = 12;
    let fmt = null;
    while (off + 8 <= head.byteLength) {
      const id = fourcc(head, off);
      const size = head.getUint32(off + 4, true);
      if (id === "fmt " && off + 24 <= head.byteLength) {
        let format = head.getUint16(off + 8, true);
        if (format === 0xfffe && size >= 26 && off + 34 <= head.byteLength) format = head.getUint16(off + 32, true);
        fmt = { format, channels: head.getUint16(off + 10, true), sampleRate: head.getUint32(off + 12, true), bits: head.getUint16(off + 22, true) };
      } else if (id === "data") {
        const dataOffset = off + 8;
        // A session cut short by a crash can leave the size at 0 or too large: the file says how much there is.
        const avail = file.size - dataOffset;
        return fmt ? { fmt, dataOffset, dataSize: size > 0 && size <= avail ? size : avail } : null;
      }
      off += 8 + size + (size % 2);
    }
    return null;
  }

  /**
   * A mono PCM WAV stem straight into a CompactPcm, read in slices (no AudioBuffer, no file copy). 16-bit
   * files and 24-bit files whose samples all sit on the 16-bit grid become Int16; otherwise float32 (the
   * decoder switches when it meets the first sample off the grid). null for anything else (stereo, another
   * rate than options.sampleRate, float or 32-bit files): the caller decodes those as before.
   */
  async function decodeWavCompact(file, options) {
    const o = options || {};
    const h = await readWavHead(file);
    if (!h) return null;
    const { format, channels, bits, sampleRate } = h.fmt;
    if (channels !== 1 || format !== 1 || !(bits === 16 || bits === 24)) return null;
    if (o.sampleRate && Math.abs(sampleRate - o.sampleRate) > 0.5) return null;
    const bps = bits / 8;
    const frames = Math.floor(h.dataSize / bps);
    if (frames <= 0) return null;
    let ints = new Int16Array(frames);
    let floats = o.forceFloat ? new Float32Array(frames) : null;
    if (floats) ints = null;
    const sliceFrames = Math.max(1, Math.floor((Number(o.sliceBytes) || 8 * 1024 * 1024) / bps));
    for (let f0 = 0; f0 < frames; f0 += sliceFrames) {
      const n = Math.min(sliceFrames, frames - f0);
      const raw = await file.slice(h.dataOffset + f0 * bps, h.dataOffset + (f0 + n) * bps).arrayBuffer();
      if (raw.byteLength < n * bps) throw new Error(`"${file.name}" ended early while reading (${f0 + Math.floor(raw.byteLength / bps)} of ${frames} frames).`);
      const b = new Uint8Array(raw);
      if (bits === 16) {
        const v = new DataView(raw);
        if (ints) for (let i = 0; i < n; i += 1) ints[f0 + i] = v.getInt16(2 * i, true);
        else for (let i = 0; i < n; i += 1) floats[f0 + i] = v.getInt16(2 * i, true) / 32768;
      } else {
        let i = 0;
        let p = 0;
        if (ints) {
          for (; i < n; i += 1, p += 3) {
            if (b[p] !== 0) break; // off the 16-bit grid: this stem is kept as float32
            const x = b[p + 1] | (b[p + 2] << 8);
            ints[f0 + i] = x & 0x8000 ? x - 0x10000 : x;
          }
          if (i < n) {
            floats = new Float32Array(frames);
            for (let j = 0; j < f0 + i; j += 1) floats[j] = ints[j] / 32768;
            ints = null;
          }
        }
        for (; i < n; i += 1, p += 3) {
          let x = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16);
          if (x & 0x800000) x |= ~0xffffff;
          floats[f0 + i] = x / 8388608;
        }
      }
      if (typeof o.onProgress === "function") o.onProgress((f0 + n) / frames);
    }
    return floats ? new CompactPcm(floats, 1, sampleRate) : new CompactPcm(ints, 1 / 32768, sampleRate);
  }

  async function decodeWavProgressive(file, ctx, options) {
    const o = options || {};
    if (!file || !(file.size > 44) || typeof file.slice !== "function") return null;
    const head = new DataView(await file.slice(0, Math.min(file.size, 65536)).arrayBuffer());
    if (head.byteLength < 44 || fourcc(head, 0) !== "RIFF" || fourcc(head, 8) !== "WAVE") return null;
    let off = 12;
    let fmt = null;
    let dataOffset = -1;
    let dataSize = 0;
    while (off + 8 <= head.byteLength) {
      const id = fourcc(head, off);
      const size = head.getUint32(off + 4, true);
      if (id === "fmt " && off + 24 <= head.byteLength) {
        let format = head.getUint16(off + 8, true);
        if (format === 0xfffe && size >= 26 && off + 34 <= head.byteLength) format = head.getUint16(off + 32, true);
        fmt = { format, channels: head.getUint16(off + 10, true), sampleRate: head.getUint32(off + 12, true), bits: head.getUint16(off + 22, true) };
      } else if (id === "data") {
        dataOffset = off + 8;
        // A session cut short by a crash can leave the size at 0 or too large: the file says how much there is.
        const avail = file.size - dataOffset;
        dataSize = size > 0 && size <= avail ? size : avail;
        break;
      }
      off += 8 + size + (size % 2);
    }
    if (!fmt || dataOffset < 0) return null;
    const { format, channels, bits } = fmt;
    const isFloat = format === 3 && bits === 32;
    if (!(isFloat || (format === 1 && (bits === 16 || bits === 24 || bits === 32))) || channels < 1 || channels > 8) return null;
    if (ctx.sampleRate && Math.abs(fmt.sampleRate - ctx.sampleRate) > 0.5) return null;
    const bps = bits / 8;
    const block = bps * channels;
    const frames = Math.floor(dataSize / block);
    if (frames <= 0) return null;
    const audioBuf = ctx.createBuffer(channels, frames, fmt.sampleRate);
    const sliceFrames = Math.max(1, Math.floor((Number(o.sliceBytes) || 8 * 1024 * 1024) / block));
    const tmp = Array.from({ length: channels }, () => new Float32Array(sliceFrames));
    for (let f0 = 0; f0 < frames; f0 += sliceFrames) {
      const n = Math.min(sliceFrames, frames - f0);
      const raw = await file.slice(dataOffset + f0 * block, dataOffset + (f0 + n) * block).arrayBuffer();
      if (raw.byteLength < n * block) throw new Error(`"${file.name}" ended early while reading (${f0 + Math.floor(raw.byteLength / block)} of ${frames} frames).`);
      const b = new Uint8Array(raw);
      const v = new DataView(raw);
      for (let c = 0; c < channels; c += 1) {
        const out = tmp[c];
        let p = c * bps;
        if (bits === 24) {
          for (let i = 0; i < n; i += 1, p += block) {
            let x = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16);
            if (x & 0x800000) x |= ~0xffffff;
            out[i] = x / 8388608;
          }
        } else if (bits === 16) {
          for (let i = 0; i < n; i += 1, p += block) out[i] = v.getInt16(p, true) / 32768;
        } else if (isFloat) {
          for (let i = 0; i < n; i += 1, p += block) out[i] = v.getFloat32(p, true);
        } else {
          for (let i = 0; i < n; i += 1, p += block) out[i] = v.getInt32(p, true) / 2147483648;
        }
        audioBuf.copyToChannel(n === sliceFrames ? out : out.subarray(0, n), c, f0);
      }
      if (typeof o.onProgress === "function") o.onProgress((f0 + n) / frames);
    }
    return audioBuf;
  }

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

  // scale: for a CompactPcm's 16-bit data (1 / 32768); 1 for float samples.
  function extractPeaks(floatArray, buckets = 4800, scale = 1) {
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
        const v = floatArray[i] * scale;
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

  function buildWaveformPyramid(floatArray, scale = 1) {
    const len = floatArray ? floatArray.length : 0;
    if (len === 0) {
      const empty = { min: new Float32Array(0), max: new Float32Array(0) };
      return { coarse: empty, medium: empty, fine: empty };
    }
    return {
      coarse: extractPeaks(floatArray, 1200, scale),
      medium: extractPeaks(floatArray, 4800, scale),
      fine: extractPeaks(floatArray, 24000, scale)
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
    CompactPcm,
    readWavHead,
    decodeWavCompact,
    decodeWavProgressive,
    decodeWavFallback,
    extractPeaks,
    buildWaveformPyramid,
    pickPyramidTier,
    concatFloat32Chunks
  };
});
