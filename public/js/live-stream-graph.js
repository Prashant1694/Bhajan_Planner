/**
 * Live console audio graph: builds the two-channel strip + master graph and applies console settings.
 * DOM-free (the studio UI calls it); takes the AudioContext and AudioWorkletNode as inputs, so the wiring
 * is unit-tested with a mock context (tests/studioLiveGraph.test.js).
 *
 * Signal flow per channel: pin gains -> Trim -> HPF/HPF2 -> LPF -> 3-band EQ -> dynamics (shared strip
 * processor; native de-esser/compressor only when AudioWorklet is unavailable) -> Fader -> Mute -> Pan.
 * Raw recording taps the pin gains before Trim. Master: 5-band EQ -> dynamics -> output -> broadcast tap.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./live-stream-dsp"));
  } else {
    root.LiveStudioGraph = factory(root.LiveStreamDsp);
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function (Dsp) {
  "use strict";

  function dbToLinearGain(db) {
    const n = Number(db) || 0;
    return Math.pow(10, Math.max(-24, Math.min(24, n)) / 20);
  }

  function resolvePinIndicesForRoute(spec) {
    const s = String(spec == null ? "none" : spec).trim().toLowerCase();
    if (s === "none" || s === "off" || s === "-1" || !s) return [];
    if (s === "stereo") return [0, 1];
    if (s.startsWith("stereo:")) {
      const parts = s.split(":").slice(1);
      const a = Number(parts[0]);
      const b = Number(parts[1]);
      return [Number.isFinite(a) ? a : 0, Number.isFinite(b) ? b : 1];
    }
    const idx = Number(s);
    return Number.isInteger(idx) && idx >= 0 ? [idx] : [];
  }

  function gainArrayForRoute(spec, totalPins) {
    const n = Math.max(1, Number(totalPins) || 1);
    const gains = new Array(n).fill(0);
    const pins = resolvePinIndicesForRoute(spec).filter((p) => p >= 0 && p < n);
    if (pins.length === 0) return gains;
    const weight = pins.length > 1 ? 1 / pins.length : 1;
    pins.forEach((p) => {
      gains[p] = weight;
    });
    return gains;
  }

  // Hall reverb impulse: a user-loaded IR wins, then the DSP hall model, then a simple noise tail.
  function buildReverbImpulse(ctx, reverbCfg, seconds, customIrBuffer) {
    if (customIrBuffer && customIrBuffer.sampleRate === (ctx && ctx.sampleRate)) {
      return customIrBuffer;
    }
    const rev = reverbCfg || {};
    if (Dsp && typeof Dsp.buildHallImpulseResponse === "function") {
      return Dsp.buildHallImpulseResponse(ctx, {
        decay: seconds,
        preDelayMs: rev.preDelayMs !== undefined ? Number(rev.preDelayMs) : 20,
        preset: rev.preset || "medium_prayer_hall",
        toneHz: rev.toneHz !== undefined ? Number(rev.toneHz) : 7600,
        roomSize: rev.roomSize !== undefined ? Number(rev.roomSize) : 62,
        stereoWidth: rev.stereoWidth !== undefined ? Number(rev.stereoWidth) : 110
      });
    }
    const rate = ctx.sampleRate || 48000;
    const len = Math.max(rate * 0.3, Math.floor(rate * Math.min(3.5, Math.max(0.4, seconds))));
    const impulse = ctx.createBuffer(2, len, rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const decay = Math.pow(1 - i / len, 2.6);
        const white = Math.random() * 2 - 1;
        lp = lp * 0.65 + white * 0.35;
        data[i] = lp * decay * 0.6;
      }
    }
    return impulse;
  }

  /**
   * opts: { source, mode ("device" | "asio" | "file"), hwChannels, impulse (AudioBuffer),
   *         onDspMeters(role, meters), onDryPcmFallback(ch1, ch2), AudioWorkletNodeImpl }
   * Returns { nodes, workletNode }. Worklet modules (live-stream-dsp.js, live-stream-worklet.js) must
   * already be added to ctx.audioWorklet.
   */
  function buildLiveGraph(ctx, opts = {}) {
    const AWN = opts.AudioWorkletNodeImpl !== undefined
      ? opts.AudioWorkletNodeImpl
      : (typeof AudioWorkletNode === "function" ? AudioWorkletNode : null);
    const source = opts.source;
    const mode = opts.mode || "device";
    const hwChannels = Math.max(1, Number(opts.hwChannels) || 1);
    const onDspMeters = typeof opts.onDspMeters === "function" ? opts.onDspMeters : () => { };
    const onDryPcmFallback = typeof opts.onDryPcmFallback === "function" ? opts.onDryPcmFallback : null;

    try {
      source.channelInterpretation = "discrete";
    } catch (_) { }
    const splitterCount = mode === "asio" ? 2 : Math.max(1, hwChannels, source.channelCount || 1);
    const splitter = ctx.createChannelSplitter(splitterCount);
    try {
      splitter.channelCount = splitterCount;
      splitter.channelCountMode = "explicit";
      splitter.channelInterpretation = "discrete";
    } catch (_) { }
    source.connect(splitter);

    // Channel routing matrix: supports arbitrary N-pin hardware inputs -> CH 1 (Vocals) & CH 2 (Instruments)
    const rawPinAnalysers = [];
    const ch1PinGains = [];
    const ch2PinGains = [];
    for (let pin = 0; pin < splitterCount; pin++) {
      const g1 = ctx.createGain();
      const g2 = ctx.createGain();
      splitter.connect(g1, pin);
      splitter.connect(g2, pin);
      ch1PinGains.push(g1);
      ch2PinGains.push(g2);
      if (mode !== "asio" && pin < hwChannels) {
        const pinAn = ctx.createAnalyser();
        pinAn.fftSize = 256;
        pinAn.smoothingTimeConstant = 0.25;
        splitter.connect(pinAn, pin);
        rawPinAnalysers.push(pinAn);
      }
    }
    const ch1FromL = ch1PinGains[0];
    const ch1FromR = ch1PinGains[1] || null;
    const ch2FromL = ch2PinGains[0];
    const ch2FromR = ch2PinGains[1] || null;

    // Both channels use the same order: Trim -> HPF1/HPF2 -> LPF -> 3-band EQ -> Dynamics -> Fader -> Mute -> Pan.
    // Dynamics = the shared strip processor (gate, de-esser, comp, limiter; the same code as the offline render in LiveStreamDsp).
    // The native de-esser/compressor are only connected as a fallback when AudioWorklet is unavailable,
    // never in series with it (a neutralised DynamicsCompressor still adds ~6 ms look-ahead delay).
    const vocalTrimGain = ctx.createGain();
    const vocalHpf = ctx.createBiquadFilter();
    vocalHpf.type = "highpass";
    vocalHpf.Q.value = 0.707;
    const vocalHpf2 = ctx.createBiquadFilter();
    vocalHpf2.type = "highpass";
    vocalHpf2.Q.value = 0.707;
    vocalHpf2.frequency.value = 10;
    const vocalLpf = ctx.createBiquadFilter();
    vocalLpf.type = "lowpass";
    vocalLpf.Q.value = 0.707;
    vocalLpf.frequency.value = 20000;
    const vocalEqLow = ctx.createBiquadFilter();
    vocalEqLow.type = "lowshelf";
    vocalEqLow.frequency.value = 220;
    const vocalEqMid = ctx.createBiquadFilter();
    vocalEqMid.type = "peaking";
    vocalEqMid.frequency.value = 3200;
    vocalEqMid.Q.value = 1.1;
    let vocalProDspNode = null;
    try {
      vocalProDspNode = new AWN(ctx, "bp-pro-dsp", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1]
      });
      vocalProDspNode.port.onmessage = (ev) => {
        if (ev.data && ev.data.type === "dsp-meters") {
          onDspMeters("vocal", ev.data);
        }
      };
    } catch (_) {
      vocalProDspNode = null;
    }
    const vocalDeesser = ctx.createBiquadFilter();
    vocalDeesser.type = "peaking";
    vocalDeesser.frequency.value = 6500;
    vocalDeesser.Q.value = 3.2;
    const vocalEqHigh = ctx.createBiquadFilter();
    vocalEqHigh.type = "highshelf";
    vocalEqHigh.frequency.value = 9000;
    const vocalComp = ctx.createDynamicsCompressor();
    vocalComp.knee.value = 10;
    vocalComp.attack.value = 0.006;
    vocalComp.release.value = 0.16;
    const vocalGain = ctx.createGain();
    const vocalMuteGain = ctx.createGain();
    const vocalAnalyser = ctx.createAnalyser();
    vocalAnalyser.fftSize = 1024;
    const vocalPreRevSendGain = ctx.createGain();
    const vocalPostRevSendGain = ctx.createGain();
    const vocalPanner = typeof ctx.createStereoPanner === "function" ? ctx.createStereoPanner() : null;

    ch1PinGains.forEach((g) => g.connect(vocalTrimGain));
    let vocalPreFader = vocalTrimGain
      .connect(vocalHpf)
      .connect(vocalHpf2)
      .connect(vocalLpf)
      .connect(vocalEqLow)
      .connect(vocalEqMid)
      .connect(vocalEqHigh);
    vocalPreFader = vocalProDspNode
      ? vocalPreFader.connect(vocalProDspNode)
      : vocalPreFader.connect(vocalDeesser).connect(vocalComp);

    const vocalPostFader = vocalPreFader
      .connect(vocalGain)
      .connect(vocalMuteGain);
    vocalPostFader.connect(vocalAnalyser);
    let vocalOut = vocalPostFader;
    if (vocalPanner) {
      vocalOut = vocalPostFader.connect(vocalPanner);
    }

    // Ch2 Instruments: same order as Ch1 (see above).
    const instTrimGain = ctx.createGain();
    const instHpf = ctx.createBiquadFilter();
    instHpf.type = "highpass";
    instHpf.Q.value = 0.707;
    const instHpf2 = ctx.createBiquadFilter();
    instHpf2.type = "highpass";
    instHpf2.Q.value = 0.707;
    instHpf2.frequency.value = 10;
    const instLpf = ctx.createBiquadFilter();
    instLpf.type = "lowpass";
    instLpf.Q.value = 0.707;
    instLpf.frequency.value = 20000;
    const instEqLow = ctx.createBiquadFilter();
    instEqLow.type = "lowshelf";
    instEqLow.frequency.value = 90;
    const instEqMid = ctx.createBiquadFilter();
    instEqMid.type = "peaking";
    instEqMid.frequency.value = 450;
    instEqMid.Q.value = 1.0;
    const instEqHigh = ctx.createBiquadFilter();
    instEqHigh.type = "highshelf";
    instEqHigh.frequency.value = 4500;
    let instProDspNode = null;
    try {
      instProDspNode = new AWN(ctx, "bp-pro-dsp", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1]
      });
      instProDspNode.port.onmessage = (ev) => {
        if (ev.data && ev.data.type === "dsp-meters") {
          onDspMeters("inst", ev.data);
        }
      };
    } catch (_) {
      instProDspNode = null;
    }
    const instComp = ctx.createDynamicsCompressor();
    instComp.knee.value = 8;
    instComp.attack.value = 0.014;
    instComp.release.value = 0.18;
    const instGain = ctx.createGain();
    const instMuteGain = ctx.createGain();
    const instAnalyser = ctx.createAnalyser();
    instAnalyser.fftSize = 1024;
    const instPreRevSendGain = ctx.createGain();
    const instPostRevSendGain = ctx.createGain();
    const instPanner = typeof ctx.createStereoPanner === "function" ? ctx.createStereoPanner() : null;

    ch2PinGains.forEach((g) => g.connect(instTrimGain));
    let instPreFader = instTrimGain
      .connect(instHpf)
      .connect(instHpf2)
      .connect(instLpf)
      .connect(instEqLow)
      .connect(instEqMid)
      .connect(instEqHigh);
    instPreFader = instProDspNode ? instPreFader.connect(instProDspNode) : instPreFader.connect(instComp);

    const instPostFader = instPreFader
      .connect(instGain)
      .connect(instMuteGain);
    instPostFader.connect(instAnalyser);
    let instOut = instPostFader;
    if (instPanner) {
      instOut = instPostFader.connect(instPanner);
    }

    // Stereo Pan Sum + Independent Per-Channel Pre/Post Reverb Bus
    const mixCenterMerger = ctx.createGain();
    instOut.connect(mixCenterMerger);
    vocalOut.connect(mixCenterMerger);

    const splitMasterGate = ctx.createGain();
    const stereoPassGain = ctx.createGain();
    mixCenterMerger.connect(splitMasterGate);
    source.connect(stereoPassGain);

    const reverbSendGain = ctx.createGain();
    const convolver = ctx.createConvolver();
    convolver.buffer = opts.impulse || null;
    const reverbReturnGain = ctx.createGain();
    const reverbAnalyser = ctx.createAnalyser();
    reverbAnalyser.fftSize = 512;

    vocalPreFader.connect(vocalPreRevSendGain).connect(convolver);
    vocalPostFader.connect(vocalPostRevSendGain).connect(convolver);
    instPreFader.connect(instPreRevSendGain).connect(convolver);
    instPostFader.connect(instPostRevSendGain).connect(convolver);
    stereoPassGain.connect(reverbSendGain).connect(convolver);
    convolver.connect(reverbReturnGain).connect(reverbAnalyser);

    // 5-Band Master EQ
    const m80 = ctx.createBiquadFilter();
    m80.type = "lowshelf";
    m80.frequency.value = 80;
    const m250 = ctx.createBiquadFilter();
    m250.type = "peaking";
    m250.frequency.value = 250;
    m250.Q.value = 1.0;
    const m1k = ctx.createBiquadFilter();
    m1k.type = "peaking";
    m1k.frequency.value = 1000;
    m1k.Q.value = 0.9;
    const m3k5 = ctx.createBiquadFilter();
    m3k5.type = "peaking";
    m3k5.frequency.value = 3500;
    m3k5.Q.value = 1.1;
    const m10k = ctx.createBiquadFilter();
    m10k.type = "highshelf";
    m10k.frequency.value = 10000;

    const glueComp = ctx.createDynamicsCompressor();
    glueComp.knee.value = 12;
    glueComp.attack.value = 0.02;
    glueComp.release.value = 0.25;

    let masterProDspNode = null;
    try {
      masterProDspNode = new AWN(ctx, "bp-pro-dsp", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });
      masterProDspNode.port.onmessage = (ev) => {
        if (ev.data && ev.data.type === "dsp-meters") {
          onDspMeters("master", ev.data);
        }
      };
    } catch (_) {
      masterProDspNode = null;
    }

    // Live loudness target (absent when the FX core is not loaded in the worklet: the chain just skips it).
    let masterLevelerNode = null;
    try {
      masterLevelerNode = new AWN(ctx, "bp-loudness-leveler", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: { params: { enabled: 0 } }
      });
      masterLevelerNode.port.onmessage = (ev) => {
        if (ev.data && ev.data.type === "leveler-meters") onDspMeters("leveler", ev.data);
      };
    } catch (_) {
      masterLevelerNode = null;
    }

    const limiter = ctx.createDynamicsCompressor();
    limiter.knee.value = 0;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.08;

    const masterOutGain = ctx.createGain();
    const broadcastMuteGain = ctx.createGain();
    const masterAnalyser = ctx.createAnalyser();
    masterAnalyser.fftSize = 1024;

    splitMasterGate.connect(m80);
    stereoPassGain.connect(m80);
    reverbAnalyser.connect(m80);

    // Master: 5-band EQ -> dynamics (glue comp + true-peak limiter in the shared strip processor, so an offline render
    // sounds the same). Native glue/limiter only as a fallback when AudioWorklet is unavailable.
    let masterLimChain = m80.connect(m250).connect(m1k).connect(m3k5).connect(m10k);
    if (masterLevelerNode) masterLimChain = masterLimChain.connect(masterLevelerNode);
    masterLimChain = masterProDspNode
      ? masterLimChain.connect(masterProDspNode)
      : masterLimChain.connect(glueComp).connect(limiter);
    masterLimChain.connect(masterOutGain);
    masterOutGain.connect(broadcastMuteGain).connect(masterAnalyser);

    let dryWorkletNode = null;
    try {
      dryWorkletNode = new AWN(ctx, "bp-dry-capture", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: "explicit",
        channelInterpretation: "discrete"
      });
    } catch (_) {
      dryWorkletNode = null;
    }

    const workletNode = new AWN(ctx, "bp-pcm-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2]
    });
    const silentSink = ctx.createGain();
    silentSink.gain.value = 0;
    masterAnalyser.connect(workletNode).connect(silentSink).connect(ctx.destination);

    let dryFallbackNode = null;
    const dryPreMerger = ctx.createChannelMerger(2);
    try {
      dryPreMerger.channelCountMode = "explicit";
      dryPreMerger.channelInterpretation = "discrete";
    } catch (_) { }
    ch1PinGains.forEach((g) => g.connect(dryPreMerger, 0, 0));
    ch2PinGains.forEach((g) => g.connect(dryPreMerger, 0, 1));

    if (dryWorkletNode) {
      dryPreMerger.connect(dryWorkletNode).connect(silentSink);
    } else if (typeof ctx.createScriptProcessor === "function") {
      try {
        dryFallbackNode = ctx.createScriptProcessor(2048, 2, 2);
        dryPreMerger.connect(dryFallbackNode).connect(silentSink);
        dryFallbackNode.onaudioprocess = function (ev) {
          if (!onDryPcmFallback) return;
          const c1 = new Float32Array(ev.inputBuffer.getChannelData(0));
          const c2 = new Float32Array(
            ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : c1
          );
          onDryPcmFallback(c1, c2);
        };
      } catch (_) {
        dryFallbackNode = null;
      }
    }

    // Earphone monitor routing (True Pre-Fader PFL Solo + Post Master Listen & setSinkId)
    const monitorDest = ctx.createMediaStreamDestination();
    const monMasterGain = ctx.createGain();
    const monInstPflGain = ctx.createGain();
    const monVocalPflGain = ctx.createGain();
    const monStereoMerger = ctx.createChannelMerger(2);

    masterOutGain.connect(monMasterGain).connect(monitorDest);
    instPreFader.connect(monStereoMerger, 0, 0);
    instPreFader.connect(monStereoMerger, 0, 1);
    const vocalPflMerger = ctx.createChannelMerger(2);
    vocalPreFader.connect(vocalPflMerger, 0, 0);
    vocalPreFader.connect(vocalPflMerger, 0, 1);

    monStereoMerger.connect(monInstPflGain).connect(monitorDest);
    vocalPflMerger.connect(monVocalPflGain).connect(monitorDest);

    const nodes = {
      source,
      splitter,
      rawPinAnalysers,
      ch1PinGains,
      ch2PinGains,
      ch1FromL,
      ch1FromR,
      ch2FromL,
      ch2FromR,
      instTrimGain,
      instGain,
      instHpf,
      instHpf2,
      instLpf,
      instEqLow,
      instEqMid,
      instEqHigh,
      instProDspNode,
      instComp,
      instAnalyser,
      instMuteGain,
      instPreRevSendGain,
      instPostRevSendGain,
      instPanner,
      vocalTrimGain,
      vocalGain,
      vocalHpf,
      vocalHpf2,
      vocalLpf,
      vocalEqLow,
      vocalEqMid,
      vocalProDspNode,
      vocalDeesser,
      vocalEqHigh,
      vocalComp,
      vocalAnalyser,
      vocalMuteGain,
      vocalPreRevSendGain,
      vocalPostRevSendGain,
      vocalPanner,
      splitMasterGate,
      stereoPassGain,
      reverbSendGain,
      convolver,
      reverbReturnGain,
      reverbAnalyser,
      m80,
      m250,
      m1k,
      m3k5,
      m10k,
      glueComp,
      masterProDspNode,
      masterLevelerNode,
      limiter,
      masterOutGain,
      broadcastMuteGain,
      masterAnalyser,
      monitorDest,
      monMasterGain,
      monInstPflGain,
      monVocalPflGain,
      dryWorkletNode,
      dryFallbackNode,
      workletNode,
      silentSink,
      dryPreMerger,
      mixCenterMerger,
      monStereoMerger,
      vocalPflMerger
    };
    return { nodes, workletNode };
  }

  function applyStripEqToNodes(ramp, eq, hpf, hpf2, lpf, low, mid, high) {
    ramp(hpf.frequency, eq.hpfHz);
    if (hpf2) ramp(hpf2.frequency, eq.hpf2Hz);
    if (lpf) ramp(lpf.frequency, eq.lpfHz);
    ramp(low.gain, eq.b1Gain);
    ramp(mid.frequency, eq.b2Freq);
    ramp(mid.Q, eq.b2Q);
    ramp(mid.gain, eq.b2Gain);
    ramp(high.gain, eq.b3Gain);
  }

  // Applies console settings to a graph from buildLiveGraph. env carries the few runtime flags that are
  // not part of the stored settings (monitor/solo state, bridge routing channel).
  function applyConfigToGraph(ctx, nodes, config, env = {}) {
    if (!nodes || !ctx) return {};
    const c = config;
    const ramp = (param, value) => {
      if (!param) return;
      param.setTargetAtTime(value, ctx.currentTime, 0.025);
    };
    const isSplit = c.mode !== "stereo";

    // Channel routing matrix: supports arbitrary N-pin hardware mono/stereo pairs or None per bus
    // Dry capture ALWAYS taps ch1PinGains/ch2PinGains strictly upstream of Trim, EQ, Dynamics & Faders
    const ch1List = Array.isArray(nodes.ch1PinGains)
      ? nodes.ch1PinGains
      : [nodes.ch1FromL, nodes.ch1FromR].filter(Boolean);
    const ch2List = Array.isArray(nodes.ch2PinGains)
      ? nodes.ch2PinGains
      : [nodes.ch2FromL, nodes.ch2FromR].filter(Boolean);

    let bridgeRoutingSig = env.lastBridgeRoutingSig || "";
    if (env.bridgeRoutingActive) {
      // The native bridge routes pins itself: tell it once per change, then use its two buses as-is.
      const routeSig = `${c.ch1InputSource}|${c.ch2InputSource}`;
      if (bridgeRoutingSig !== routeSig) {
        bridgeRoutingSig = routeSig;
        if (typeof env.sendBridgeCommand === "function") {
          env.sendBridgeCommand({ type: "set-routing", ch1: c.ch1InputSource, ch2: c.ch2InputSource });
        }
      }
      ch1List.forEach((g, idx) => ramp(g.gain, idx === 0 && c.ch1InputSource !== "none" ? 1 : 0));
      ch2List.forEach((g, idx) => ramp(g.gain, idx === 1 && c.ch2InputSource !== "none" ? 1 : 0));
    } else {
      const g1 = gainArrayForRoute(c.ch1InputSource, ch1List.length);
      const g2 = gainArrayForRoute(c.ch2InputSource, ch2List.length);
      ch1List.forEach((g, idx) => ramp(g.gain, g1[idx] || 0));
      ch2List.forEach((g, idx) => ramp(g.gain, g2[idx] || 0));
    }
    if (isSplit) {
      ramp(nodes.splitMasterGate.gain, 1);
      ramp(nodes.stereoPassGain.gain, 0);
    } else {
      ramp(nodes.splitMasterGate.gain, 0);
      ramp(nodes.stereoPassGain.gain, 1);
    }

    // Channel 2 (Instruments): Trim -> HPF1/HPF2 -> LPF -> 3-Band EQ -> ProDSP -> Fader -> Mute -> Sends -> Pan
    const inst = c.inst;
    if (nodes.instTrimGain) {
      const instSign = inst.polarity ? -1 : 1;
      ramp(nodes.instTrimGain.gain, instSign * dbToLinearGain(inst.trimDb || 0));
    }
    // EQ + dynamics values come from the shared mapping, so an offline copy of the strip is exactly the same.
    const instStrip = Dsp.mapLiveChannelToStrip("inst", inst);
    applyStripEqToNodes(ramp, instStrip.eq, nodes.instHpf, nodes.instHpf2, nodes.instLpf, nodes.instEqLow, nodes.instEqMid, nodes.instEqHigh);
    if (nodes.instProDspNode && nodes.instProDspNode.port) {
      nodes.instProDspNode.port.postMessage({ type: "params", params: instStrip.dynamics });
    }
    if (nodes.instComp) {
      if (!nodes.instProDspNode && inst.comp) {
        ramp(nodes.instComp.threshold, Number(inst.compThreshDb ?? -16));
        ramp(nodes.instComp.ratio, Number(inst.compRatio ?? 2.5));
      } else {
        ramp(nodes.instComp.threshold, 0);
        ramp(nodes.instComp.ratio, 1);
      }
    }
    ramp(nodes.instGain.gain, (inst.gain ?? 100) / 100);
    ramp(nodes.instMuteGain.gain, inst.mute ? 0 : 1);
    const instRevLvl = Math.max(0, Math.min(1.5, Number(inst.reverbSend ?? 65) / 100));
    if (nodes.instPreRevSendGain) {
      ramp(nodes.instPreRevSendGain.gain, isSplit && inst.preFaderSend && !inst.mute ? instRevLvl : 0);
    }
    if (nodes.instPostRevSendGain) {
      ramp(nodes.instPostRevSendGain.gain, isSplit && !inst.preFaderSend ? instRevLvl : 0);
    }
    if (nodes.instPanner && nodes.instPanner.pan) {
      ramp(nodes.instPanner.pan, Math.max(-1, Math.min(1, (inst.pan || 0) / 100)));
    }

    // Channel 1 (Vocals): Trim -> HPF1/HPF2 -> LPF -> 3-Band EQ -> ProDSP -> Fader -> Mute -> Sends -> Pan
    const vocal = c.vocal;
    if (nodes.vocalTrimGain) {
      const vocalSign = vocal.polarity ? -1 : 1;
      ramp(nodes.vocalTrimGain.gain, vocalSign * dbToLinearGain(vocal.trimDb || 0));
    }
    const vocalStrip = Dsp.mapLiveChannelToStrip("vocal", vocal);
    applyStripEqToNodes(ramp, vocalStrip.eq, nodes.vocalHpf, nodes.vocalHpf2, nodes.vocalLpf, nodes.vocalEqLow, nodes.vocalEqMid, nodes.vocalEqHigh);
    // Native de-esser is only in the signal path as the no-AudioWorklet fallback.
    const deessAmount = Math.max(0, Number(vocal.deesser) || 0);
    if (nodes.vocalDeesser) {
      ramp(nodes.vocalDeesser.frequency, Math.max(3500, Math.min(11000, Number(vocal.deessFreq) || 6500)));
      ramp(nodes.vocalDeesser.Q, Number(vocal.deessQ) || 3.2);
      ramp(nodes.vocalDeesser.gain, nodes.vocalProDspNode ? 0 : -deessAmount * 0.4);
    }
    if (nodes.vocalProDspNode && nodes.vocalProDspNode.port) {
      nodes.vocalProDspNode.port.postMessage({ type: "params", params: vocalStrip.dynamics });
    }

    if (!nodes.vocalProDspNode && vocal.comp !== false) {
      ramp(nodes.vocalComp.threshold, Number(vocal.compThreshDb ?? -18));
      ramp(nodes.vocalComp.ratio, Number(vocal.compRatio ?? 3.5));
    } else {
      ramp(nodes.vocalComp.threshold, 0);
      ramp(nodes.vocalComp.ratio, 1);
    }
    ramp(nodes.vocalGain.gain, (vocal.gain ?? 112) / 100);
    ramp(nodes.vocalMuteGain.gain, vocal.mute ? 0 : 1);
    const vocalRevLvl = Math.max(0, Math.min(1.5, Number(vocal.reverbSend ?? 100) / 100));
    if (nodes.vocalPreRevSendGain) {
      ramp(nodes.vocalPreRevSendGain.gain, isSplit && vocal.preFaderSend && !vocal.mute ? vocalRevLvl : 0);
    }
    if (nodes.vocalPostRevSendGain) {
      ramp(nodes.vocalPostRevSendGain.gain, isSplit && !vocal.preFaderSend ? vocalRevLvl : 0);
    }
    if (nodes.vocalPanner && nodes.vocalPanner.pan) {
      ramp(nodes.vocalPanner.pan, Math.max(-1, Math.min(1, (vocal.pan || 0) / 100)));
    }

    // Reverb send & return
    ramp(nodes.reverbSendGain.gain, isSplit ? 0 : 0.65);
    const revReturnAmt = Math.max(0, Math.min(1, (Number(c.reverb.wet) || 0) / 100));
    if (nodes.reverbReturnGain) {
      ramp(nodes.reverbReturnGain.gain, revReturnAmt);
    }

    // 5-Band Master EQ (bypass handled by the shared mapping)
    const masterStrip = Dsp.mapLiveMasterToStrip(c.master);
    ramp(nodes.m80.gain, masterStrip.eq.b1Gain);
    ramp(nodes.m250.gain, masterStrip.eq.b2Gain);
    ramp(nodes.m1k.gain, masterStrip.eq.b3Gain);
    ramp(nodes.m3k5.gain, masterStrip.eq.b4Gain);
    ramp(nodes.m10k.gain, masterStrip.eq.b5Gain);

    // Master Bus Glue Compressor
    if (nodes.glueComp) {
      if (c.master.glueComp !== false) {
        ramp(nodes.glueComp.threshold, -14);
        ramp(nodes.glueComp.ratio, 2.2);
      } else {
        ramp(nodes.glueComp.threshold, 0);
        ramp(nodes.glueComp.ratio, 1);
      }
    }

    // Live loudness target
    if (nodes.masterLevelerNode && nodes.masterLevelerNode.port) {
      nodes.masterLevelerNode.port.postMessage({
        type: "params",
        params: {
          enabled: c.master.loudnessLeveler !== false ? 1 : 0,
          targetLufs: Number.isFinite(Number(c.master.loudnessTargetLufs)) ? Number(c.master.loudnessTargetLufs) : -16
        }
      });
    }

    // Master Lookahead True-Peak Limiter (-1.0 dBTP default)
    const limOn = c.master.limiter !== false;
    if (nodes.masterProDspNode && nodes.masterProDspNode.port) {
      nodes.masterProDspNode.port.postMessage({
        type: "params",
        params: masterStrip.dynamics
      });
      ramp(nodes.limiter.threshold, 0);
      ramp(nodes.limiter.ratio, 1);
    } else if (limOn) {
      ramp(nodes.limiter.threshold, -1.0);
      ramp(nodes.limiter.ratio, 20);
    } else {
      ramp(nodes.limiter.threshold, 0);
      ramp(nodes.limiter.ratio, 1);
    }

    ramp(nodes.masterOutGain.gain, (c.master.gain ?? 100) / 100);
    ramp(nodes.broadcastMuteGain.gain, env.broadcastMuted ? 0 : 1);

    // Earphone Monitor & True Pre-Fader Listen (PFL) Solo routing
    const monitorVolume = Number(env.monitorVolume ?? 0.8);
    if (!env.monitorEnabled) {
      ramp(nodes.monMasterGain.gain, 0);
      ramp(nodes.monInstPflGain.gain, 0);
      ramp(nodes.monVocalPflGain.gain, 0);
    } else if (env.soloChannel === "inst") {
      ramp(nodes.monMasterGain.gain, 0);
      ramp(nodes.monInstPflGain.gain, monitorVolume);
      ramp(nodes.monVocalPflGain.gain, 0);
    } else if (env.soloChannel === "vocal") {
      ramp(nodes.monMasterGain.gain, 0);
      ramp(nodes.monInstPflGain.gain, 0);
      ramp(nodes.monVocalPflGain.gain, monitorVolume);
    } else {
      ramp(nodes.monMasterGain.gain, monitorVolume);
      ramp(nodes.monInstPflGain.gain, 0);
      ramp(nodes.monVocalPflGain.gain, 0);
    }
    return { bridgeRoutingSig };
  }

  // Detaches worklet message handlers and disconnects processing nodes. Closing the AudioContext
  // releases everything else.
  function disposeLiveGraph(nodes) {
    if (!nodes) return;
    ["dryWorkletNode", "vocalProDspNode", "instProDspNode", "masterProDspNode", "masterLevelerNode", "workletNode"].forEach((key) => {
      const node = nodes[key];
      if (!node) return;
      try {
        if (node.port) node.port.onmessage = null;
        node.disconnect();
      } catch (_) { }
    });
    if (nodes.dryFallbackNode) {
      try {
        nodes.dryFallbackNode.onaudioprocess = null;
        nodes.dryFallbackNode.disconnect();
      } catch (_) { }
    }
  }

  return {
    dbToLinearGain,
    resolvePinIndicesForRoute,
    gainArrayForRoute,
    buildReverbImpulse,
    buildLiveGraph,
    applyConfigToGraph,
    disposeLiveGraph
  };
});
