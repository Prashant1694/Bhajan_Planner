/**
 * Where the DAW's streamed export (live-stream-master-stream.js) puts the master: one "sink" per format,
 * written into the session folder while it renders (a two-hour master never has to sit in memory).
 *
 * - WAV 16/24-bit: as before.
 * - FLAC 16/24-bit: the studio's own encoder (live-stream-flac.js) in a worker; every frame is decoded again
 *   and compared while encoding, and the finished file is read back from the SSD and its MD5 checked.
 * - MP3: the LAME worker (live-stream-export.js).
 * - AAC (.m4a) and Opus (.opus): the browser's own encoders (WebCodecs), packed into M4A / Ogg by
 *   live-stream-containers.js.
 * Lossy sinks also decode what they produced (WebCodecs AudioDecoder) and measure it, so the quality gate
 * judges what listeners will hear. Each sink: { write(left, right), close() -> { file, onDisk, decoded,
 * lossless, details }, abort() }.
 *
 * DOM-free: browser features come from `env` (defaults: the page's globals), so Node tests can pass fakes.
 * Tested in tests/studioExportSinks.test.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(root);
  } else {
    root.LiveStreamExportSinks = factory(root);
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function (root) {
  "use strict";

  function defaultEnv(env = {}) {
    const pick = (k) => (env[k] !== undefined ? env[k] : root[k]);
    return {
      Dsp: pick("LiveStreamDsp"),
      WavUtils: pick("LiveStreamWavUtils"),
      Flac: pick("LiveStreamFlac"),
      Containers: pick("LiveStreamContainers"),
      DawExport: pick("LiveStudioExport"),
      QualityGate: pick("LiveStreamQualityGate"),
      AudioEncoder: pick("AudioEncoder"),
      AudioDecoder: pick("AudioDecoder"),
      AudioData: pick("AudioData"),
      EncodedAudioChunk: pick("EncodedAudioChunk"),
      Worker: pick("Worker"),
      File: pick("File"),
      flacWorkerUrl: env.flacWorkerUrl || "/js/live-stream-flac-worker.js?v=1.0",
      yieldFn: env.yieldFn || (() => new Promise((r) => setTimeout(r, 0)))
    };
  }

  // ---- where the bytes go -------------------------------------------------------------------------
  /**
   * The session folder when there is one (writer: { write, writeAt(position, bytes, endPosition), close,
   * abort }), else memory. patch() overwrites bytes already written (FLAC's STREAMINFO, M4A's mdat size).
   */
  // Small pieces (an AAC frame is ~500 bytes) are gathered into writes of up to this size: every write to the
  // bridge's folder is a round trip, and 3,600 of them made a 77 s AAC export take a minute.
  const WRITE_BLOCK_BYTES = 1024 * 1024;

  function openTarget(writer, name, mime, FileImpl) {
    if (writer) {
      let size = 0;
      let chain = Promise.resolve();
      let failed = null;
      let pending = [];
      let pendingBytes = 0;
      const run = (fn) => {
        chain = chain.then(fn).catch((e) => { failed = failed || e; });
        return chain;
      };
      const flushPending = () => {
        if (!pendingBytes) return chain;
        const block = new Uint8Array(pendingBytes);
        let o = 0;
        pending.forEach((p) => {
          block.set(p, o);
          o += p.length;
        });
        pending = [];
        pendingBytes = 0;
        return run(() => writer.write(block));
      };
      return {
        onDisk: true,
        append(bytes) {
          if (!bytes || !bytes.length) return chain;
          size += bytes.length;
          pending.push(bytes.slice());
          pendingBytes += bytes.length;
          return pendingBytes >= WRITE_BLOCK_BYTES ? flushPending() : chain;
        },
        patch(offset, bytes) {
          flushPending();
          const end = size;
          return run(() => writer.writeAt(offset, bytes, end));
        },
        size: () => size,
        async close() {
          flushPending();
          await chain;
          if (failed) throw failed;
          return { file: await writer.close(), onDisk: true };
        },
        async abort() {
          await chain;
          await writer.abort();
        }
      };
    }
    const parts = [];
    let size = 0;
    return {
      onDisk: false,
      append(bytes) {
        if (bytes && bytes.length) {
          parts.push(bytes.slice());
          size += bytes.length;
        }
        return Promise.resolve();
      },
      patch(offset, bytes) {
        let pos = 0;
        for (const p of parts) {
          const end = pos + p.length;
          if (offset < end && offset + bytes.length > pos) {
            const from = Math.max(offset, pos);
            const to = Math.min(offset + bytes.length, end);
            p.set(bytes.subarray(from - offset, to - offset), from - pos);
          }
          pos = end;
        }
        return Promise.resolve();
      },
      size: () => size,
      async close() {
        return { file: new FileImpl(parts, name, { type: mime }), onDisk: false };
      },
      async abort() {
        parts.length = 0;
      }
    };
  }

  // ---- samples ------------------------------------------------------------------------------------
  // The same numbers as the WAV writer (LiveStreamWavUtils.floatToPcmBytes): 24-bit = one 2^23 scale.
  function floatToInt24(x) {
    const out = new Int32Array(x.length);
    for (let i = 0; i < x.length; i += 1) {
      let s = x[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      let v = Math.round(s * 8388608);
      if (v > 8388607) v = 8388607;
      else if (v < -8388608) v = -8388608;
      out[i] = v;
    }
    return out;
  }

  function quantize(env, x, bitDepth) {
    if (bitDepth === 24) return floatToInt24(x);
    return Int32Array.from(env.WavUtils.floatToInt16Dithered(x, { dither: true }));
  }

  // ---- decoding what was encoded (for the quality gate) -------------------------------------------
  function planar(ad) {
    const n = ad.numberOfFrames;
    const ch = ad.numberOfChannels;
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    try {
      ad.copyTo(L, { planeIndex: 0, format: "f32-planar" });
      if (ch > 1) ad.copyTo(R, { planeIndex: 1, format: "f32-planar" });
      else R.set(L);
      return [L, R];
    } catch (_) { }
    // Interleaved float output (no format conversion in this browser).
    const inter = new Float32Array(n * ch);
    ad.copyTo(inter, { planeIndex: 0 });
    for (let i = 0; i < n; i += 1) {
      L[i] = inter[i * ch];
      R[i] = ch > 1 ? inter[i * ch + 1] : inter[i * ch];
    }
    return [L, R];
  }

  /**
   * Decodes a stream of encoded packets and measures it: loudness, true peak, clipped samples, length.
   * skipFrames: decoder priming to leave out (Opus pre-skip, the AAC encoder delay).
   * keepFrames: the first frames decoded (after skipFrames) are kept for the encoder-delay probe.
   */
  function createDecodedMeter(env, o) {
    if (typeof env.AudioDecoder !== "function" || typeof env.EncodedAudioChunk !== "function") return null;
    const meter = env.Dsp.createLoudnessMeter(o.sampleRate);
    const clips = env.QualityGate.createClipCounter();
    let frames = 0;
    let skip = Math.max(0, Math.round(o.skipFrames || 0));
    const keep = Math.max(0, Math.round(o.keepFrames || 0));
    const kept = keep ? new Float32Array(keep) : null;
    let keptN = 0;
    let failed = null;
    const dec = new env.AudioDecoder({
      output: (ad) => {
        try {
          let [L, R] = planar(ad);
          if (skip > 0) {
            const k = Math.min(skip, L.length);
            skip -= k;
            L = L.subarray(k);
            R = R.subarray(k);
          }
          if (kept && keptN < keep) {
            const k = Math.min(keep - keptN, L.length);
            kept.set(L.subarray(0, k), keptN);
            keptN += k;
          }
          if (L.length) {
            meter.push(L, R);
            clips.push(L, R);
            frames += L.length;
          }
        } catch (err) {
          failed = failed || err;
        } finally {
          ad.close();
        }
      },
      error: (e) => { failed = failed || e; }
    });
    const cfg = { codec: o.codec, sampleRate: o.sampleRate, numberOfChannels: o.channels || 2 };
    if (o.description) cfg.description = o.description;
    dec.configure(cfg);
    let ts = 0;
    return {
      async push(bytes, durationUs) {
        if (failed) return;
        dec.decode(new env.EncodedAudioChunk({ type: "key", timestamp: ts, duration: durationUs || undefined, data: bytes }));
        ts += durationUs || 0;
        while (!failed && dec.decodeQueueSize > 32) await env.yieldFn();
      },
      async finish() {
        try {
          await dec.flush();
        } catch (err) {
          failed = failed || err;
        }
        try { dec.close(); } catch (_) { }
        if (failed) throw failed;
        const m = meter.result();
        const c = clips.result();
        return {
          integratedLufs: m.integratedLufs,
          truePeakDb: m.truePeakDb,
          samplePeakDb: c.samplePeakDb,
          clippedSamples: c.clippedSamples,
          durationSec: frames / o.sampleRate,
          frames,
          loudness: m,
          head: kept ? kept.subarray(0, keptN) : null
        };
      }
    };
  }

  // Waits while an encoder or decoder has too much queued (WebCodecs work is asynchronous).
  async function drain(env, codec, max) {
    while (codec.encodeQueueSize > max) await env.yieldFn();
  }

  function audioData(env, L, R, sampleRate, timestampFrames) {
    const n = L.length;
    const data = new Float32Array(2 * n);
    data.set(L, 0);
    data.set(R, n);
    return new env.AudioData({ format: "f32-planar", sampleRate, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((timestampFrames * 1e6) / sampleRate), data });
  }

  /** Can this browser make AAC / Opus? { aac, opus } (WebCodecs isConfigSupported). */
  async function probeEncoders(env0 = {}) {
    const env = defaultEnv(env0);
    const out = { aac: false, opus: false };
    if (typeof env.AudioEncoder !== "function" || typeof env.AudioEncoder.isConfigSupported !== "function") return out;
    const test = async (cfg) => {
      try {
        return Boolean((await env.AudioEncoder.isConfigSupported(cfg)).supported);
      } catch (_) {
        return false;
      }
    };
    out.opus = await test({ codec: "opus", sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 });
    out.aac = await test({ codec: "mp4a.40.2", sampleRate: 48000, numberOfChannels: 2, bitrate: 192000 });
    out.aac44 = await test({ codec: "mp4a.40.2", sampleRate: 44100, numberOfChannels: 2, bitrate: 192000 });
    return out;
  }

  // ---- WAV ----------------------------------------------------------------------------------------
  async function openWavSink(o, env) {
    const W = env.WavUtils;
    const name = o.fileName || "final-master.wav";
    const target = openTarget(o.writer, name, "audio/wav", env.File);
    const header = W.buildWavHeader({ sampleRate: o.sampleRate, numChannels: 2, bitDepth: o.bitDepth, dataByteLength: o.frames * 2 * (o.bitDepth / 8) });
    await target.append(header);
    let inter = new Float32Array(0);
    return {
      async write(L, R) {
        const n = L.length;
        if (inter.length < 2 * n) inter = new Float32Array(2 * n);
        for (let i = 0; i < n; i += 1) {
          inter[2 * i] = L[i];
          inter[2 * i + 1] = R[i];
        }
        await target.append(W.floatToPcmBytes(inter.subarray(0, 2 * n), o.bitDepth, { dither: o.bitDepth === 16 }));
      },
      async close() {
        const res = await target.close();
        return Object.assign(res, { decoded: null, lossless: { verified: true, detail: `${o.bitDepth}-bit PCM written as rendered.` }, details: { bytes: target.size() } });
      },
      abort: () => target.abort()
    };
  }

  // ---- FLAC ---------------------------------------------------------------------------------------
  async function openFlacSink(o, env) {
    if (!env.Worker) throw new Error("FLAC export needs Web Worker support.");
    const name = o.fileName || "final-master.flac";
    const target = openTarget(o.writer, name, "audio/flac", env.File);
    const worker = new env.Worker(env.flacWorkerUrl);
    let failed = null;
    let posted = 0;
    let acked = 0;
    let wake = null;
    let doneMsg = null;
    let header = null;
    const waiters = { header: null, done: null };
    const kick = () => {
      const w = wake;
      wake = null;
      if (w) w();
    };
    const fail = (err) => {
      failed = failed || err;
      kick();
      if (waiters.header) waiters.header.reject(failed);
      if (waiters.done) waiters.done.reject(failed);
    };
    worker.onerror = (ev) => fail(new Error((ev && ev.message) || "The FLAC encoder stopped."));
    worker.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.type === "header") {
        header = m;
        target.append(new Uint8Array(m.bytes));
        if (waiters.header) waiters.header.resolve();
      } else if (m.type === "data") {
        target.append(new Uint8Array(m.bytes));
      } else if (m.type === "encoded") {
        acked += 1;
        kick();
      } else if (m.type === "done") {
        doneMsg = m;
        if (waiters.done) waiters.done.resolve();
      } else if (m.type === "error") {
        fail(new Error(`FLAC encoder: ${m.message}`));
      }
    };
    const headerReady = new Promise((resolve, reject) => { waiters.header = { resolve, reject }; });
    worker.postMessage({
      type: "init",
      sampleRate: o.sampleRate,
      channels: 2,
      bitsPerSample: o.bitDepth,
      totalSamples: o.frames,
      tags: o.tags || {},
      seekPoints: Math.min(1000, Math.max(0, Math.ceil(o.frames / o.sampleRate / 10))),
      verify: true
    });
    await headerReady;
    const stop = () => {
      try { worker.terminate(); } catch (_) { }
    };
    return {
      async write(L, R) {
        if (failed) throw failed;
        const l = quantize(env, L, o.bitDepth);
        const r = quantize(env, R, o.bitDepth);
        worker.postMessage({ type: "encode", channels: [l, r] }, [l.buffer, r.buffer]);
        posted += 1;
        while (!failed && posted - acked > 4) await new Promise((resolve) => { wake = resolve; });
        if (failed) throw failed;
      },
      async close() {
        try {
          if (failed) throw failed;
          const finished = new Promise((resolve, reject) => { waiters.done = { resolve, reject }; });
          worker.postMessage({ type: "finish" });
          await finished;
        } finally {
          stop();
        }
        await target.append(new Uint8Array(doneMsg.bytes));
        await target.patch(header.streamInfoOffset, new Uint8Array(doneMsg.streamInfoBlock));
        if (doneMsg.seekTableBlock && header.seekTableOffset >= 0) await target.patch(header.seekTableOffset, new Uint8Array(doneMsg.seekTableBlock));
        const res = await target.close();
        // Read the file back from the SSD and decode it: the MD5 of its samples must be the encoder's.
        let lossless = { verified: false, detail: "The FLAC file was not checked." };
        if (env.Flac && typeof env.Flac.createStreamDecoder === "function" && o.verifyFile !== false) {
          if (typeof o.onVerifyProgress === "function") o.onVerifyProgress(0);
          const dec = env.Flac.createStreamDecoder();
          const step = 4 * 1024 * 1024;
          for (let off = 0; off < res.file.size; off += step) {
            dec.push(new Uint8Array(await res.file.slice(off, Math.min(res.file.size, off + step)).arrayBuffer()));
            if (typeof o.onVerifyProgress === "function") o.onVerifyProgress(Math.min(1, (off + step) / res.file.size));
            await env.yieldFn();
          }
          const fin = dec.finish();
          const same = fin.ok && fin.computedMd5Hex === doneMsg.md5Hex && fin.totalSamples === o.frames;
          lossless = {
            verified: same,
            detail: same
              ? `Read back from the SSD and decoded: all ${fin.totalSamples.toLocaleString("en-US")} samples per channel match (MD5 ${doneMsg.md5Hex.slice(0, 12)}...).`
              : `The FLAC file read back from the SSD does not match what was encoded (${fin.totalSamples} of ${o.frames} samples, MD5 ${fin.ok ? "ok" : "mismatch"}).`
          };
        }
        return Object.assign(res, { decoded: null, lossless, details: { md5: doneMsg.md5Hex, frames: doneMsg.frames, bytes: target.size() } });
      },
      async abort() {
        stop();
        await target.abort();
      }
    };
  }

  // ---- MP3 ----------------------------------------------------------------------------------------
  async function openMp3Sink(o, env) {
    const name = o.fileName || "final-master.mp3";
    const target = openTarget(o.writer, name, "audio/mpeg", env.File);
    const meter = o.measure === false ? null : createDecodedMeter(env, { codec: "mp3", sampleRate: o.sampleRate, channels: 2 });
    const split = meter && env.Containers ? env.Containers.createMp3FrameSplitter() : null;
    let pending = Promise.resolve();
    const feed = (frames) => {
      frames.forEach((f) => {
        pending = pending.then(() => meter.push(f.bytes, Math.round((f.samples * 1e6) / f.sampleRate)));
      });
    };
    const enc = env.DawExport.createMp3Stream({
      sampleRate: o.sampleRate,
      kbps: o.kbps,
      toInt16: (x) => env.WavUtils.floatToInt16Dithered(x, { dither: true }),
      onChunk: (bytes) => {
        target.append(bytes);
        if (split) feed(split.push(bytes));
      }
    });
    return {
      write: (L, R) => enc.push(L, R),
      async close() {
        await enc.finish();
        let decoded = null;
        if (split) {
          feed(split.flush());
          await pending;
          decoded = await meter.finish().catch(() => null);
        }
        const res = await target.close();
        return Object.assign(res, { decoded, lossless: null, details: { bytes: target.size(), kbps: o.kbps } });
      },
      async abort() {
        enc.abort();
        await target.abort();
      }
    };
  }

  // ---- AAC in .m4a, Opus in .opus (WebCodecs) -----------------------------------------------------
  /**
   * The AAC encoder's delay (priming) in this browser, measured once: a click encoded and decoded again.
   * The M4A's edit list then skips exactly that much, so the file starts and ends where the master does.
   */
  const aacDelayCache = new Map();
  async function measureAacDelay(env0, sampleRate, kbps) {
    const env = env0 && env0.Dsp && env0.yieldFn ? env0 : defaultEnv(env0);
    const key = `${sampleRate}:${kbps}`;
    if (aacDelayCache.has(key)) return aacDelayCache.get(key);
    const job = (async () => {
      const n = Math.round(sampleRate * 0.5);
      const at = 4096;
      const chunks = [];
      let desc = null;
      const enc = new env.AudioEncoder({
        output: (c, meta) => {
          const b = new Uint8Array(c.byteLength);
          c.copyTo(b);
          chunks.push({ b, d: c.duration });
          if (meta && meta.decoderConfig && meta.decoderConfig.description && !desc) desc = new Uint8Array(meta.decoderConfig.description);
        },
        error: () => { }
      });
      enc.configure({ codec: "mp4a.40.2", sampleRate, numberOfChannels: 2, bitrate: kbps * 1000, aac: { format: "aac" } });
      const L = new Float32Array(n);
      L[at] = 0.9;
      enc.encode(audioData(env, L, L, sampleRate, 0));
      await enc.flush();
      enc.close();
      const meter = createDecodedMeter(env, { codec: "mp4a.40.2", sampleRate, channels: 2, description: desc, keepFrames: n });
      for (const c of chunks) await meter.push(c.b, c.d);
      const res = await meter.finish();
      let best = 0;
      let pos = 0;
      for (let i = 0; i < res.head.length; i += 1) {
        if (Math.abs(res.head[i]) > best) {
          best = Math.abs(res.head[i]);
          pos = i;
        }
      }
      return best > 0.05 ? Math.max(0, pos - at) : 0;
    })().catch(() => {
      aacDelayCache.delete(key); // measure again next time rather than keep a failure
      return 0;
    });
    aacDelayCache.set(key, job);
    return job;
  }

  async function openWebCodecsSink(o, env, kind) {
    if (typeof env.AudioEncoder !== "function") throw new Error("This browser cannot encode AAC / Opus (no WebCodecs).");
    const isOpus = kind === "opus";
    const sr = o.sampleRate;
    const name = o.fileName || (isOpus ? "final-master.opus" : "final-master.m4a");
    const target = openTarget(o.writer, name, isOpus ? "audio/ogg" : "audio/mp4", env.File);
    const C = env.Containers;
    const aacDelay = isOpus ? 0 : await measureAacDelay(env, sr, o.kbps);
    let mux = null;
    let meter = null;
    let failed = null;
    let pending = Promise.resolve();
    let packets = 0;
    const startMux = (description) => {
      if (isOpus) {
        mux = C.createOggOpusWriter({ opusHead: description, tags: o.tags || {}, vendor: "Bhajan Planner" });
        const head = C.parseOpusHead(description);
        meter = o.measure === false ? null : createDecodedMeter(env, { codec: "opus", sampleRate: 48000, channels: 2, description, skipFrames: head.preSkip });
      } else {
        mux = C.createM4aWriter({ sampleRate: sr, channels: 2, audioSpecificConfig: description, bitrate: o.kbps * 1000, encoderDelay: aacDelay, title: (o.tags || {}).TITLE, date: (o.tags || {}).DATE });
        meter = o.measure === false ? null : createDecodedMeter(env, { codec: "mp4a.40.2", sampleRate: sr, channels: 2, description, skipFrames: aacDelay });
      }
      target.append(mux.header());
    };
    const enc = new env.AudioEncoder({
      output: (chunk, meta) => {
        try {
          const bytes = new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          if (!mux) {
            const d = meta && meta.decoderConfig && meta.decoderConfig.description;
            if (!d) throw new Error(`The ${isOpus ? "Opus" : "AAC"} encoder did not describe its stream.`);
            startMux(new Uint8Array(d.buffer ? d.buffer.slice(d.byteOffset || 0, (d.byteOffset || 0) + d.byteLength) : d));
          }
          const samples = isOpus ? Math.round(((chunk.duration || 20000) * 48000) / 1e6) : 1024;
          target.append(isOpus ? mux.packet(bytes, samples) : mux.frame(bytes, 1024));
          packets += 1;
          if (meter) pending = pending.then(() => meter.push(bytes, chunk.duration || undefined));
        } catch (err) {
          failed = failed || err;
        }
      },
      error: (e) => { failed = failed || e; }
    });
    const cfg = isOpus
      ? { codec: "opus", sampleRate: 48000, numberOfChannels: 2, bitrate: o.kbps * 1000, bitrateMode: "variable", opus: { complexity: 10, frameDuration: 20000, signal: "music", application: "audio" } }
      : { codec: "mp4a.40.2", sampleRate: sr, numberOfChannels: 2, bitrate: o.kbps * 1000, aac: { format: "aac" } };
    try {
      enc.configure(cfg);
    } catch (err) {
      if (!isOpus) throw err;
      enc.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 2, bitrate: o.kbps * 1000 });
    }
    let written = 0;
    return {
      async write(L, R) {
        if (failed) throw failed;
        enc.encode(audioData(env, L, R, sr, written));
        written += L.length;
        await drain(env, enc, 16);
        if (failed) throw failed;
      },
      async close() {
        await enc.flush();
        enc.close();
        if (failed) throw failed;
        if (!mux) throw new Error("The encoder produced no audio.");
        if (isOpus) {
          await target.append(mux.finish(written));
        } else {
          const fin = mux.finish(written);
          await target.append(fin.tail);
          await target.patch(fin.mdatPatch.offset, fin.mdatPatch.bytes);
        }
        await pending;
        const decoded = meter ? await meter.finish().catch(() => null) : null;
        if (decoded && isOpus) decoded.durationSec = Math.min(decoded.durationSec, written / 48000); // the last packet's padding is trimmed by the file's end
        if (decoded && !isOpus) decoded.durationSec = Math.min(decoded.durationSec, written / sr);
        const res = await target.close();
        return Object.assign(res, { decoded, lossless: null, details: { bytes: target.size(), kbps: o.kbps, packets, encoderDelay: aacDelay } });
      },
      async abort() {
        try { enc.close(); } catch (_) { }
        await target.abort();
      }
    };
  }

  /**
   * The sink for a format (LiveStreamFinishSession.formatById(...)). options: { format, sampleRate, frames,
   * writer (the session folder's artifact writer, or null), fileName, tags, measure, onVerifyProgress }.
   */
  async function openSink(options, env0) {
    const env = defaultEnv(env0);
    const f = options.format || {};
    const o = Object.assign({}, options, { bitDepth: f.bitDepth, kbps: f.kbps });
    if (f.container === "wav") return openWavSink(o, env);
    if (f.container === "flac") return openFlacSink(o, env);
    if (f.container === "mp3") return openMp3Sink(o, env);
    if (f.container === "m4a") return openWebCodecsSink(o, env, "aac");
    if (f.container === "ogg") return openWebCodecsSink(o, env, "opus");
    throw new Error(`Unknown export format: ${f.id || "?"}`);
  }

  return { openSink, openTarget, probeEncoders, createDecodedMeter, floatToInt24, measureAacDelay };
});
