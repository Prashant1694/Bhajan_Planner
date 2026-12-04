/**
 * AudioWorklet Processors for Bhajan Planner Professional Audio Workstation:
 * 1. "bp-pcm-capture"  - MPEG-frame-aligned master stereo capture -> Web Worker MP3
 * 2. "bp-dry-capture"  - Pre-FX lossless float PCM capture + sample frame clock & dual-input telemetry
 * 3. "bp-asio-ingest"  - Bridge audio ingest: jitter buffer + clock-drift compensation (LiveStreamDsp)
 * 4. "bp-pro-dsp"      - Strip dynamics (gate, de-esser, comp, limiter) from LiveStreamDsp (shared with its offline render)
 *
 * Requires live-stream-dsp.js to be added to the AudioWorklet first.
 */

function clampUnit(v) {
  return v > 1 ? 1 : v < -1 ? -1 : v;
}

// Shared DSP (filters, K-weighting, BS.1770 true-peak kernels, strip dynamics) lives in live-stream-dsp.js,
// which the studio adds to this AudioWorkletGlobalScope first. One implementation for live and offline processing.
const WorkletDsp = globalThis.LiveStreamDsp;
if (!WorkletDsp || typeof WorkletDsp.createStripDynamicsProcessor !== "function") {
  throw new Error("live-stream-dsp.js must be added to the AudioWorklet before live-stream-worklet.js");
}
const WORKLET_BS1770_PHASES = WorkletDsp.BS1770_PHASES;

class BpPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.blockSize = 2304;
    this.leftBuf = new Int16Array(this.blockSize);
    this.rightBuf = new Int16Array(this.blockSize);
    this.offset = 0;

    this.ditherSeed = 0x5f3759df;
    this.peakL = 0;
    this.peakR = 0;
    this.truePeak = 0;
    this.sumLSq = 0;
    this.sumRSq = 0;
    this.kwSumSq = 0;
    this.mSamples = 0;
    this.mBlocks = 0;

    this.tpRingL = new Float32Array(12);
    this.tpRingR = new Float32Array(12);
    this.tpIdx = 0;

    const kw = WorkletDsp.getKWeightingBiquads(typeof sampleRate === "number" ? sampleRate : 48000);
    this.kwS1 = kw.stage1;
    this.kwS2 = kw.stage2;
    this.k1x1L = 0; this.k1x2L = 0; this.k1y1L = 0; this.k1y2L = 0;
    this.k2x1L = 0; this.k2x2L = 0; this.k2y1L = 0; this.k2y2L = 0;
    this.k1x1R = 0; this.k1x2R = 0; this.k1y1R = 0; this.k1y2R = 0;
    this.k2x1R = 0; this.k2x2R = 0; this.k2y1R = 0; this.k2y2R = 0;

    // The mix goes to the page (for the encoder) only while the studio asks for it: { type: "capture", on }
    // (audit P7.6). The meters' telemetry is sent either way.
    this.capturing = true;
    this.port.onmessage = (ev) => {
      if (ev.data && ev.data.type === "capture") {
        this.capturing = Boolean(ev.data.on);
        this.offset = 0;
      }
    };
  }

  _nextRand() {
    this.ditherSeed = (this.ditherSeed * 1664525 + 1013904223) >>> 0;
    return this.ditherSeed / 4294967296;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) {
      return true;
    }

    const inL = input[0];
    const inR = input[1] || input[0];
    const len = inL.length;
    const s1c = this.kwS1;
    const s2c = this.kwS2;
    const inv15 = 1 / 32768;

    for (let i = 0; i < len; i++) {
      const fL = inL[i];
      const fR = inR[i];
      const aL = fL < 0 ? -fL : fL;
      const aR = fR < 0 ? -fR : fR;
      if (aL > this.peakL) this.peakL = aL;
      if (aR > this.peakR) this.peakR = aR;
      if (aL > this.truePeak) this.truePeak = aL;
      if (aR > this.truePeak) this.truePeak = aR;
      this.sumLSq += fL * fL;
      this.sumRSq += fR * fR;

      // 12-tap polyphase 4x True Peak
      this.tpRingL[this.tpIdx] = fL;
      this.tpRingR[this.tpIdx] = fR;
      const prevIdx = (this.tpIdx + 1) % 12;
      this.tpIdx = prevIdx;
      for (let p = 0; p < 4; p++) {
        const k = WORKLET_BS1770_PHASES[p];
        let accL = 0;
        let accR = 0;
        for (let t = 0; t < 12; t++) {
          const rIdx = (this.tpIdx + t) % 12;
          accL += this.tpRingL[rIdx] * k[t];
          accR += this.tpRingR[rIdx] * k[t];
        }
        const tL = accL < 0 ? -accL : accL;
        const tR = accR < 0 ? -accR : accR;
        if (tL > this.truePeak) this.truePeak = tL;
        if (tR > this.truePeak) this.truePeak = tR;
      }

      // BS.1770-4 K-Weighting L+R
      const y1L = s1c.b0 * fL + s1c.b1 * this.k1x1L + s1c.b2 * this.k1x2L - s1c.a1 * this.k1y1L - s1c.a2 * this.k1y2L;
      this.k1x2L = this.k1x1L; this.k1x1L = fL; this.k1y2L = this.k1y1L; this.k1y1L = y1L;
      const kwL = s2c.b0 * y1L + s2c.b1 * this.k2x1L + s2c.b2 * this.k2x2L - s2c.a1 * this.k2y1L - s2c.a2 * this.k2y2L;
      this.k2x2L = this.k2x1L; this.k2x1L = y1L; this.k2y2L = this.k2y1L; this.k2y1L = kwL;

      const y1R = s1c.b0 * fR + s1c.b1 * this.k1x1R + s1c.b2 * this.k1x2R - s1c.a1 * this.k1y1R - s1c.a2 * this.k1y2R;
      this.k1x2R = this.k1x1R; this.k1x1R = fR; this.k1y2R = this.k1y1R; this.k1y1R = y1R;
      const kwR = s2c.b0 * y1R + s2c.b1 * this.k2x1R + s2c.b2 * this.k2x2R - s2c.a1 * this.k2y1R - s2c.a2 * this.k2y2R;
      this.k2x2R = this.k2x1R; this.k2x1R = y1R; this.k2y2R = this.k2y1R; this.k2y1R = kwR;

      this.kwSumSq += kwL * kwL + kwR * kwR;
      this.mSamples++;

      if (this.capturing) {
        // TPDF dither before 16-bit quantization
        const tpdfL = (this._nextRand() - this._nextRand()) * inv15;
        const tpdfR = (this._nextRand() - this._nextRand()) * inv15;
        const l = clampUnit(fL + tpdfL);
        const r = clampUnit(fR + tpdfR);

        this.leftBuf[this.offset] = l < 0 ? (l * 32768) | 0 : (l * 32767) | 0;
        this.rightBuf[this.offset] = r < 0 ? (r * 32768) | 0 : (r * 32767) | 0;
        this.offset++;

        if (this.offset >= this.blockSize) {
          const sendL = this.leftBuf;
          const sendR = this.rightBuf;
          this.port.postMessage(
            { type: "pcm", left: sendL, right: sendR },
            [sendL.buffer, sendR.buffer]
          );
          this.leftBuf = new Int16Array(this.blockSize);
          this.rightBuf = new Int16Array(this.blockSize);
          this.offset = 0;
        }
      }

      // Telemetry every two blocks' worth of samples (as before), whether or not the mix is sent.
      if (this.mSamples >= 2 * this.blockSize) {
        const n = this.mSamples;
        this.port.postMessage({
          type: "master-telemetry",
          peakL: this.peakL,
          peakR: this.peakR,
          rmsL: Math.sqrt(this.sumLSq / n),
          rmsR: Math.sqrt(this.sumRSq / n),
          truePeak: this.truePeak,
          kwMeanSq: this.kwSumSq / n,
          frames: n
        });
        this.peakL = 0;
        this.peakR = 0;
        this.truePeak = 0;
        this.sumLSq = 0;
        this.sumRSq = 0;
        this.kwSumSq = 0;
        this.mSamples = 0;
      }
    }
    return true;
  }
}

registerProcessor("bp-pcm-capture", BpPcmCaptureProcessor);

/**
 * Pre-FX lossless float PCM capture processor.
 * Taps raw Ch1 & Ch2 before any gain/EQ/reverb in 2048-sample blocks for direct-to-SSD 24-bit WAV recording,
 * maintains hardware sample frame count, and emits dual-input isolation/level telemetry.
 */
class BpDryCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.blockSize = 2048;
    this.ch1Buf = new Float32Array(this.blockSize);
    this.ch2Buf = new Float32Array(this.blockSize);
    this.offset = 0;
    this.totalFrames = 0;
    this.blockStartFrame = 0;
    this.telemetryCounter = 0;

    this.peak1 = 0;
    this.peak2 = 0;
    this.sum1Sq = 0;
    this.sum2Sq = 0;
    this.sum12 = 0;
    this.clip1 = 0;
    this.clip2 = 0;
    this.telemSamples = 0;

    // The dry inputs go to the page only while the studio records them: { type: "capture", on } (audit P7.6).
    // The frame clock and the input telemetry go on either way.
    this.capturing = true;
    this.port.onmessage = (ev) => {
      if (ev.data && ev.data.type === "capture") {
        this.capturing = Boolean(ev.data.on);
        this.offset = 0;
        this.blockStartFrame = this.totalFrames;
        return;
      }
      if (ev.data && ev.data.type === "reset-clock") {
        this.totalFrames = 0;
        this.blockStartFrame = 0;
        this.offset = 0;
        return;
      }
      if (ev.data && ev.data.type === "flush" && this.offset > 0 && this.capturing) {
        const send1 = this.ch1Buf.slice(0, this.offset);
        const send2 = this.ch2Buf.slice(0, this.offset);
        const endFrame = this.totalFrames;
        this.port.postMessage(
          {
            type: "dry-pcm",
            ch1: send1,
            ch2: send2,
            startFrame: this.blockStartFrame,
            totalFrames: endFrame
          },
          [send1.buffer, send2.buffer]
        );
        this.blockStartFrame = endFrame;
        this.offset = 0;
      }
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) {
      return true;
    }

    const in1 = input[0];
    const hasCh2 = input.length > 1 && input[1] && input[1].length > 0;
    const in2 = hasCh2 ? input[1] : null;
    const len = in1.length;

    for (let i = 0; i < len; i++) {
      const s1 = in1[i];
      const s2 = in2 ? in2[i] : 0;
      if (this.capturing) {
        this.ch1Buf[this.offset] = s1;
        this.ch2Buf[this.offset] = s2;
      }
      this.offset++;
      this.totalFrames++;

      const a1 = s1 < 0 ? -s1 : s1;
      const a2 = s2 < 0 ? -s2 : s2;
      if (a1 > this.peak1) this.peak1 = a1;
      if (a2 > this.peak2) this.peak2 = a2;
      if (a1 >= 0.985) this.clip1++;
      if (a2 >= 0.985) this.clip2++;
      this.sum1Sq += s1 * s1;
      this.sum2Sq += s2 * s2;
      this.sum12 += s1 * s2;
      this.telemSamples++;

      if (this.offset >= this.blockSize) {
        const endFrame = this.totalFrames;
        if (this.capturing) {
          const send1 = this.ch1Buf;
          const send2 = this.ch2Buf;
          this.port.postMessage(
            {
              type: "dry-pcm",
              ch1: send1,
              ch2: send2,
              startFrame: this.blockStartFrame,
              totalFrames: endFrame,
              inputChannels: hasCh2 ? 2 : 1
            },
            [send1.buffer, send2.buffer]
          );
          this.ch1Buf = new Float32Array(this.blockSize);
          this.ch2Buf = new Float32Array(this.blockSize);
        }
        this.blockStartFrame = endFrame;
        this.offset = 0;

        this.telemetryCounter++;
        if (this.telemetryCounter >= 4 && this.telemSamples > 0) {
          const n = this.telemSamples;
          const rms1 = Math.sqrt(this.sum1Sq / n);
          const rms2 = Math.sqrt(this.sum2Sq / n);
          const denom = Math.sqrt(this.sum1Sq * this.sum2Sq);
          const corr12 = denom > 1e-12 ? this.sum12 / denom : 0;
          this.port.postMessage({
            type: "input-telemetry",
            peak1: this.peak1,
            rms1,
            peak2: this.peak2,
            rms2,
            clip1: this.clip1,
            clip2: this.clip2,
            corr12,
            inputChannels: hasCh2 ? 2 : 1,
            totalFrames: endFrame
          });
          this.telemetryCounter = 0;
          this.peak1 = 0;
          this.peak2 = 0;
          this.sum1Sq = 0;
          this.sum2Sq = 0;
          this.sum12 = 0;
          this.clip1 = 0;
          this.clip2 = 0;
          this.telemSamples = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("bp-dry-capture", BpDryCaptureProcessor);

/**
 * Lock-free ring buffer ingest for synchronized dual-mono ASIO bridge frames.
 */
// Bridge (USB interface) audio -> AudioContext. The jitter buffer + drift compensation live in
// LiveStreamDsp.createDriftCompensator (tested in tests/studioDriftCompensator.test.js): playback starts at
// a target fill and the interface/AudioContext clock difference is absorbed by a transparent resampling
// ratio, so stalls and clock drift no longer insert silence or drop samples in the raw stems.
class BpAsioIngestProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.comp = WorkletDsp.createDriftCompensator({ channels: 2, capacity: 96000 });
    this.zeros = new Float32Array(2048);
    this.telemFrames = 0;

    const onMessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === "reset") {
        this.comp.reset();
        return;
      }
      if (msg.type === "pcm-port" && msg.port) {
        // The bridge socket's worker sends the audio here directly, bypassing the page's main thread.
        if (this.pcmPort) this.pcmPort.close();
        this.pcmPort = msg.port;
        this.pcmPort.onmessage = onMessage;
        return;
      }
      if (msg.type === "asio-pcm" && msg.ch1) {
        const count = msg.ch1.length;
        const hasCh2 = Boolean(msg.ch2 && msg.channels !== 1);
        if (!hasCh2 && this.zeros.length < count) this.zeros = new Float32Array(count);
        // A mono device leaves CH2 silent (never a copy of CH1).
        this.comp.push([msg.ch1, hasCh2 ? msg.ch2 : this.zeros], count);
      }
    };
    this.pcmPort = null;
    this.port.onmessage = onMessage;
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out[0]) return true;
    const out1 = out[0];
    const out2 = out[1] && out[1] !== out1 ? out[1] : null;
    this.comp.pull([out1, out2], out1.length);

    this.telemFrames += out1.length;
    if (this.telemFrames >= 9600) {
      this.telemFrames = 0;
      const st = this.comp.stats();
      this.port.postMessage({
        type: "asio-telemetry",
        bufferedFrames: Math.round(st.bufferedFrames),
        targetFrames: st.targetFrames,
        driftPpm: st.driftPpm,
        underruns: st.underruns,
        overflows: st.overflows,
        primed: st.primed
      });
    }
    return true;
  }
}

registerProcessor("bp-asio-ingest", BpAsioIngestProcessor);

/**
 * Real-time channel/master strip dynamics (gate, de-esser, compressor, lookahead true-peak limiter).
 * The algorithm lives in LiveStreamDsp.createStripDynamicsProcessor so an offline render is identical.
 */
class BpProDspProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.engine = WorkletDsp.createStripDynamicsProcessor(sampleRate || 48000);
    this.meterFrames = 0;
    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || msg.type !== "params") return;
      const incoming = msg.params && typeof msg.params === "object" ? msg.params : msg;
      this.engine.setParams(incoming);
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0] || !output || !output[0]) return true;

    const inL = input[0];
    const inR = input[1] || input[0];
    const outL = output[0];
    const outR = output[1] || output[0];
    const len = inL.length;
    const meters = this.engine.process(inL, inR, outL, outR, len);

    this.meterFrames += len;
    if (this.meterFrames >= 3200) {
      this.meterFrames = 0;
      this.port.postMessage({
        type: "dsp-meters",
        gateGainDb: meters.gateGainDb,
        deesserGrDb: meters.deesserGrDb,
        compGrDb: meters.compGrDb,
        limiterGrDb: meters.limiterGrDb
      });
    }
    return true;
  }
}

registerProcessor("bp-pro-dsp", BpProDspProcessor);

/**
 * Live loudness target: rides the master level slowly towards a target loudness (the FX core's loudness
 * leveler), so the stream is as loud as the published archive. Sits before the master glue compressor and
 * true-peak limiter. Only the processed master hears it; the raw stems are captured before any of this.
 * Needs live-stream-fx-core.js in this AudioWorklet scope (added between the DSP and this file).
 */
const WorkletFxCore = typeof globalThis !== "undefined" ? globalThis.LiveStreamFxCore : undefined;
if (WorkletFxCore && typeof WorkletFxCore.createProcessor === "function") {
  class BpLoudnessLevelerProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const init = (options && options.processorOptions) || {};
      this.engine = WorkletFxCore.createProcessor("loudness_leveler", init.params || {}, sampleRate || 48000);
      this.meterFrames = 0;
      this.port.onmessage = (ev) => {
        const msg = ev.data;
        if (msg && msg.type === "params" && msg.params && typeof msg.params === "object") this.engine.setParams(msg.params);
      };
    }

    process(inputs, outputs) {
      const input = inputs[0];
      const output = outputs[0];
      if (!input || !input[0] || !output || !output[0]) return true;
      const outL = output[0];
      const outR = output[1] || null;
      outL.set(input[0]);
      if (outR) outR.set(input[1] || input[0]);
      this.engine.process(outL, outR, outL.length);
      this.meterFrames += outL.length;
      if (this.meterFrames >= 4800) {
        this.meterFrames = 0;
        const m = this.engine.meter;
        this.port.postMessage({ type: "leveler-meters", lufs: Number.isFinite(m.lufs) ? m.lufs : null, gainDb: m.gainDb });
      }
      return true;
    }
  }
  registerProcessor("bp-loudness-leveler", BpLoudnessLevelerProcessor);
}
