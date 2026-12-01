/**
 * Authentic Acoustic Tanpura & Shrutibox Audio Engine for Bhajan Planner
 * Powered by studio recordings of genuine Miraj Tanpuras.
 * Lazy-initializes WebAudio strictly on user interaction (zero page-load overhead),
 * with single-cycle equal-power seamless looping and smooth string/pitch crossfading.
 */
(function () {
  "use strict";

  if (window.BhajanTanpura && window.BhajanTanpura.__initialized) {
    if (typeof window.BhajanTanpura.syncUi === "function") {
      window.BhajanTanpura.syncUi();
    }
    return;
  }

  var PREFS_STORAGE_KEY = "bp_tanpura_prefs";

  var WESTERN_NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

  var NOTE_TO_SHRUTI = {
    C: "1",
    "C#": "1.5",
    DB: "1.5",
    D: "2",
    "D#": "2.5",
    EB: "2.5",
    E: "3",
    F: "4",
    "F#": "4.5",
    GB: "4.5",
    G: "5",
    "G#": "5.5",
    AB: "5.5",
    A: "6",
    "A#": "6.5",
    BB: "6.5",
    B: "7"
  };

  var SHRUTI_TO_NOTE = {
    "1": "C",
    "1.5": "C#",
    "2": "D",
    "2.5": "D#",
    "3": "E",
    "4": "F",
    "4.5": "F#",
    "5": "G",
    "5.5": "G#",
    "6": "A",
    "6.5": "A#",
    "7": "B"
  };

  var NOTE_TO_FILE = {
    C: "c",
    "C#": "cs",
    D: "d",
    "D#": "ds",
    E: "e",
    F: "f",
    "F#": "fs",
    G: "g",
    "G#": "gs",
    A: "a",
    "A#": "as",
    B: "b"
  };

  var TRANSITION_LEVELS = {
    1: { name: "Lush & Slow", duration: 2.4 },
    2: { name: "Gentle", duration: 1.8 },
    3: { name: "Medium", duration: 1.3 },
    4: { name: "Quick", duration: 0.9 },
    5: { name: "Fast", duration: 0.5 }
  };

  var AudioContextClass = window.AudioContext || window.webkitAudioContext;
  var audioCtx = null;
  var masterGain = null;
  var acousticWarmthFilter = null;
  var singleStringFilterNode = null;
  var activeSource = null;
  var activeFadeGain = null;

  var bufferCache = new Map();
  var loadingPromises = new Map();
  var transitionSeq = 0;

  var state = {
    isPlaying: false,
    pitchNote: "C#",
    pitchNum: "1.5",
    firstString: "Pa",
    transitionSpeedLevel: 3,
    transitionSec: 1.3,
    volume: 0.7
  };

  function restorePrefs() {
    try {
      var raw = localStorage.getItem(PREFS_STORAGE_KEY);
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (parsed.pitchNote && NOTE_TO_SHRUTI[String(parsed.pitchNote).toUpperCase()]) {
          state.pitchNote = SHRUTI_TO_NOTE[NOTE_TO_SHRUTI[String(parsed.pitchNote).toUpperCase()]];
          state.pitchNum = NOTE_TO_SHRUTI[state.pitchNote];
        }
        if (parsed.firstString === "Pa" || parsed.firstString === "Ma") {
          state.firstString = parsed.firstString;
        }
        if (typeof parsed.volume === "number" && !isNaN(parsed.volume)) {
          state.volume = Math.max(0, Math.min(1, parsed.volume));
        }
        if (typeof parsed.transitionSpeedLevel === "number" && TRANSITION_LEVELS[parsed.transitionSpeedLevel]) {
          state.transitionSpeedLevel = parsed.transitionSpeedLevel;
          state.transitionSec = TRANSITION_LEVELS[parsed.transitionSpeedLevel].duration;
        }
      }
    } catch (_) {}
  }

  function savePrefs() {
    try {
      localStorage.setItem(
        PREFS_STORAGE_KEY,
        JSON.stringify({
          pitchNote: state.pitchNote,
          firstString: state.firstString,
          volume: state.volume,
          transitionSpeedLevel: state.transitionSpeedLevel
        })
      );
    } catch (_) {}
  }

  restorePrefs();

  // ---------- On phones: through an audio element (redesign R7.5) ----------
  // A phone shows its lock-screen controls, and keeps playing with the screen off, for a media element that sounds;
  // Web Audio alone shows nothing, and the silent element played beside it did not help on the user's phone
  // (2026-12-01). So on a touch screen the tanpura's own loop (the same recorded strings, made seamless) is written
  // out as half a minute of WAV (a phone treats anything under five seconds as a short sound) and played by two
  // <audio> elements in turn, crossfading on a change. Computers keep Web Audio; so does a phone where the element
  // cannot play. localStorage "bp_tanpura_element" = "1" or "0" chooses by hand (for testing).
  var useElement = (function () {
    try {
      var chosen = localStorage.getItem("bp_tanpura_element");
      if (chosen === "1") return true;
      if (chosen === "0") return false;
      return typeof Audio === "function" && Boolean(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
    } catch (_) {
      return false;
    }
  })();
  var LOOP_SECONDS = 30;
  var players = [];
  var livePlayer = null;
  var unlocked = false;
  var canFade = true;
  var elementSeq = 0;
  var wavUrls = new Map();
  // What the development site's player shows under it (R7.5 follow-up): how it sounds here, and why not the element.
  var elementNote = useElement ? "" : "not a touch screen";

  function makePlayers() {
    if (players.length) return;
    for (var i = 0; i < 2; i++) {
      var el = new Audio();
      el.loop = true;
      el.preload = "auto";
      el.addEventListener("pause", onPlayerPause);
      el.addEventListener("error", function (e) {
        var err = e.target.error;
        if (e.target.src && /^blob:/.test(e.target.src)) elementNote = "the element could not read the loop" + (err ? " (" + err.code + ")" : "");
      });
      players.push(el);
    }
    // iPhones keep an element's volume at 1 (the phone's buttons set it): then a change switches at once.
    try {
      players[0].volume = 0.5;
      canFade = Math.abs(players[0].volume - 0.5) < 0.01;
      players[0].volume = 1;
    } catch (_) {
      canFade = false;
    }
  }

  // In the tap that started the tanpura: an iPhone lets an element play later only if it played in a tap once.
  function unlockPlayers() {
    makePlayers();
    if (unlocked) return;
    unlocked = true;
    var silent = silentLoopUrl();
    players.forEach(function (el) {
      el.src = silent;
      el._ours = false;
      try {
        var p = el.play();
        if (p && typeof p.then === "function") {
          p.then(function () {
            if (el.src === silent && el !== livePlayer) {
              el._ours = true;
              el.pause();
            }
          }).catch(function () {});
        }
      } catch (_) {}
    });
  }

  // Paused by the phone (a call, another app's sound) rather than by the tanpura's own buttons: say so everywhere.
  function onPlayerPause(e) {
    var el = e.target;
    if (el._ours) {
      el._ours = false;
      return;
    }
    if (el === livePlayer && state.isPlaying) {
      livePlayer = null;
      state.isPlaying = false;
      updateWidgetUiState();
      if (window.AppShell && typeof window.AppShell.syncContextualWidgets === "function") {
        window.AppShell.syncContextualWidgets();
      }
    }
  }

  function quiet(el) {
    if (!el) return;
    clearInterval(el._fade);
    if (!el.paused) {
      el._ours = true;
      try {
        el.pause();
      } catch (_) {}
    }
  }

  // A volume ramp in small steps (an element has no ramp of its own); then pause it if asked.
  function fadeTo(el, target, seconds, thenQuiet) {
    clearInterval(el._fade);
    var from = el.volume;
    var steps = Math.max(1, Math.round((seconds * 1000) / 40));
    var n = 0;
    el._fade = setInterval(function () {
      n += 1;
      try {
        el.volume = Math.max(0, Math.min(1, from + ((target - from) * n) / steps));
      } catch (_) {}
      if (n >= steps) {
        clearInterval(el._fade);
        if (thenQuiet) quiet(el);
      }
    }, 40);
  }

  // The tanpura's seamless loop as a WAV of half a minute (16-bit, at the recording's own rate), once per file.
  function loopWavUrl(buffer) {
    var unit = buffer.getChannelData(0);
    var rate = buffer.sampleRate;
    var reps = Math.max(1, Math.ceil((LOOP_SECONDS * rate) / unit.length));
    var samples = unit.length * reps;
    var out = new ArrayBuffer(44 + samples * 2);
    var view = new DataView(out);
    var text = function (at, str) {
      for (var i = 0; i < str.length; i++) view.setUint8(at + i, str.charCodeAt(i));
    };
    text(0, "RIFF");
    view.setUint32(4, 36 + samples * 2, true);
    text(8, "WAVE");
    text(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    text(36, "data");
    view.setUint32(40, samples * 2, true);
    var one = new Int16Array(unit.length);
    for (var i = 0; i < unit.length; i++) {
      var v = Math.max(-1, Math.min(1, unit[i]));
      one[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    var pcm = new Int16Array(out, 44, samples);
    for (var r = 0; r < reps; r++) pcm.set(one, r * unit.length);
    return URL.createObjectURL(new Blob([out], { type: "audio/wav" }));
  }

  function wavFor(filename) {
    if (wavUrls.has(filename)) return wavUrls.get(filename);
    var Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    var made = fetch("/audio/tanpura/" + filename + ".wav")
      .then(function (res) {
        if (!res.ok) throw new Error("Failed to load tanpura audio: " + filename);
        return res.arrayBuffer();
      })
      .then(function (raw) {
        if (!Offline) throw new Error("No OfflineAudioContext");
        var ctx = new Offline(1, 1, 24000);
        return new Promise(function (resolve, reject) {
          var p = ctx.decodeAudioData(raw, resolve, reject);
          if (p && typeof p.then === "function") p.then(resolve, reject);
        }).then(function (decoded) {
          return loopWavUrl(createSeamlessLoopBuffer(ctx, decoded, 1.2));
        });
      });
    made.catch(function () {
      wavUrls.delete(filename);
    });
    wavUrls.set(filename, made);
    // The last four kept; an older one let go of once no element plays it.
    if (wavUrls.size > 4) {
      var oldest = wavUrls.keys().next().value;
      var gone = wavUrls.get(oldest);
      wavUrls.delete(oldest);
      gone
        .then(function (url) {
          if (!players.some(function (el) { return el.src === url; })) URL.revokeObjectURL(url);
        })
        .catch(function () {});
    }
    return made;
  }

  function elementTransition(filename) {
    var seq = ++elementSeq;
    makePlayers();
    return wavFor(filename).then(function (url) {
      if (!state.isPlaying || seq !== elementSeq) return;
      var prev = livePlayer;
      var next = players[0] === prev ? players[1] : players[0];
      clearInterval(next._fade);
      next._ours = false;
      if (next.src !== url) next.src = url;
      next.loop = true;
      // The first one starts at its full volume (a phone may pass over a player that starts silent); a change fades.
      next.volume = canFade && prev ? 0 : state.volume;
      return Promise.resolve(next.play()).then(function () {
        if (seq !== elementSeq) return;
        livePlayer = next;
        elementNote = "";
        var fade = prev ? state.transitionSec || 1.3 : 0;
        if (canFade && prev) fadeTo(next, state.volume, fade, false);
        if (prev && prev !== next) {
          if (canFade) fadeTo(prev, 0, fade, true);
          else quiet(prev);
        }
      });
    });
  }

  function stopElement() {
    elementSeq += 1;
    var el = livePlayer;
    livePlayer = null;
    players.forEach(function (p) {
      if (p !== el) quiet(p);
    });
    if (el) {
      if (canFade) fadeTo(el, 0, 0.35, true);
      else quiet(el);
    }
  }

  function getPrimaryWidget() {
    var allWidgets = document.querySelectorAll("#tanpuraFloatingWidget");
    if (allWidgets.length > 1) {
      allWidgets.forEach(function (el) {
        if (el.closest(".shell-pane, #shellDetailBody")) {
          el.remove();
        }
      });
    }
    return (
      document.querySelector("body > #tanpuraFloatingWidget") ||
      document.getElementById("tanpuraFloatingWidget")
    );
  }

  function getAudioContext() {
    if (!audioCtx && AudioContextClass) {
      audioCtx = new AudioContextClass();

      masterGain = audioCtx.createGain();
      masterGain.gain.setValueAtTime(state.volume, audioCtx.currentTime);

      var nyquistSafe = Math.max(8000, Math.floor((audioCtx.sampleRate || 44100) * 0.45));

      try {
        acousticWarmthFilter = audioCtx.createBiquadFilter();
        acousticWarmthFilter.type = "lowshelf";
        acousticWarmthFilter.frequency.setValueAtTime(180, audioCtx.currentTime);
        acousticWarmthFilter.gain.setValueAtTime(2.5, audioCtx.currentTime);
        acousticWarmthFilter.connect(masterGain);
      } catch (_) {
        acousticWarmthFilter = null;
      }

      try {
        singleStringFilterNode = audioCtx.createBiquadFilter();
        singleStringFilterNode.type = "lowpass";
        singleStringFilterNode.frequency.setValueAtTime(
          Math.min(16000, nyquistSafe),
          audioCtx.currentTime
        );
        singleStringFilterNode.Q.setValueAtTime(0.7, audioCtx.currentTime);
        singleStringFilterNode.connect(acousticWarmthFilter || masterGain);
      } catch (_) {
        singleStringFilterNode = null;
      }

      masterGain.connect(audioCtx.destination);
    }
    if (audioCtx && audioCtx.state === "suspended") {
      audioCtx.resume().catch(function () {});
    }
    return audioCtx;
  }

  function getTargetAudioInput() {
    getAudioContext();
    return singleStringFilterNode || acousticWarmthFilter || masterGain;
  }

  function applySingleStringFilter() {
    if (!singleStringFilterNode || !audioCtx) return;
    var now = audioCtx.currentTime;
    var rampTime = 0.35;
    var nyquistSafe = Math.max(8000, Math.floor((audioCtx.sampleRate || 44100) * 0.45));

    singleStringFilterNode.type = "lowpass";
    if (state.firstString === "Ma") {
      singleStringFilterNode.frequency.setTargetAtTime(
        Math.min(14000, nyquistSafe),
        now,
        rampTime
      );
      singleStringFilterNode.Q.setTargetAtTime(0.85, now, rampTime);
    } else {
      singleStringFilterNode.frequency.setTargetAtTime(
        Math.min(16000, nyquistSafe),
        now,
        rampTime
      );
      singleStringFilterNode.Q.setTargetAtTime(0.7, now, rampTime);
    }
  }

  function getSampleFilename(pitchNote, swara) {
    var base = NOTE_TO_FILE[pitchNote] || "cs";
    return swara === "Ma" ? "m" + base : base;
  }

  /**
   * Builds a single-unit equal-power seamless loop buffer (BufferSourceNode.loop = true
   * natively repeats the seamless cycle in WebAudio's C++ audio thread).
   */
  function createSeamlessLoopBuffer(ctx, rawBuffer, crossfadeDurationSec) {
    var fadeSec = crossfadeDurationSec || 1.2;
    var sampleRate = rawBuffer.sampleRate;
    var numChannels = rawBuffer.numberOfChannels;

    var maxFade = Math.min(fadeSec, rawBuffer.duration * 0.28);
    var fadeSamples = Math.round(maxFade * sampleRate);
    var unitLength = rawBuffer.length - fadeSamples;

    if (unitLength <= sampleRate || fadeSamples <= 0) {
      return rawBuffer;
    }

    var seamlessBuffer = ctx.createBuffer(numChannels, unitLength, sampleRate);
    var halfPiOverFade = (Math.PI * 0.5) / fadeSamples;

    for (var ch = 0; ch < numChannels; ch++) {
      var rawData = rawBuffer.getChannelData(ch);
      var outData = seamlessBuffer.getChannelData(ch);

      outData.set(rawData.subarray(0, unitLength), 0);

      for (var j = 0; j < fadeSamples; j++) {
        var angle = j * halfPiOverFade;
        outData[j] =
          rawData[j] * Math.sin(angle) + rawData[unitLength + j] * Math.cos(angle);
      }
    }

    return seamlessBuffer;
  }

  function loadSample(filename) {
    if (bufferCache.has(filename)) {
      return Promise.resolve(bufferCache.get(filename));
    }
    if (loadingPromises.has(filename)) {
      return loadingPromises.get(filename);
    }

    var ctx = getAudioContext();
    if (!ctx) {
      return Promise.reject(new Error("WebAudio unavailable"));
    }

    var url = "/audio/tanpura/" + filename + ".wav";

    var p = fetch(url)
      .then(function (res) {
        if (!res.ok) throw new Error("Failed to load tanpura audio: " + url);
        return res.arrayBuffer();
      })
      .then(function (arrayBuf) {
        return new Promise(function (resolve, reject) {
          ctx.decodeAudioData(arrayBuf, resolve, reject);
        });
      })
      .then(function (decodedBuffer) {
        var seamless = createSeamlessLoopBuffer(ctx, decodedBuffer, 1.2);
        bufferCache.set(filename, seamless);
        loadingPromises.delete(filename);
        return seamless;
      })
      .catch(function (err) {
        loadingPromises.delete(filename);
        console.warn("Acoustic Tanpura load warning:", err.message);
        throw err;
      });

    loadingPromises.set(filename, p);
    return p;
  }

  function parsePitchString(str) {
    if (!str) return { note: "C#", shruti: "1.5" };
    var clean = String(str).trim();

    var westMatch = clean.match(/^([A-Ga-g])(#|b|s)?/i);
    if (westMatch) {
      var letter = westMatch[1].toUpperCase();
      var acc = (westMatch[2] || "").toUpperCase();
      if (acc === "S") acc = "#";
      var noteKey = letter + acc;
      if (NOTE_TO_SHRUTI[noteKey]) {
        var canonical = SHRUTI_TO_NOTE[NOTE_TO_SHRUTI[noteKey]];
        return { note: canonical, shruti: NOTE_TO_SHRUTI[canonical] };
      }
    }

    var indMatch = clean.match(/^([\d.]+)\s*([PMpm])?/i);
    if (indMatch) {
      var num = indMatch[1];
      var numMap = {
        "1": 0,
        "1.5": 1,
        "2": 2,
        "2.5": 3,
        "3": 4,
        "4": 5,
        "4.5": 6,
        "5": 7,
        "5.5": 8,
        "6": 9,
        "6.5": 10,
        "7": 11
      };
      if (numMap[num] !== undefined) {
        var idx = numMap[num];
        if (indMatch[2] && indMatch[2].toUpperCase() === "M") {
          if (num === "2.5") {
            idx = 7;
          } else {
            idx = (idx + 5) % 12;
          }
        }
        var resolvedNote = WESTERN_NOTES[idx];
        return { note: resolvedNote, shruti: NOTE_TO_SHRUTI[resolvedNote] };
      }
    }

    return { note: "C#", shruti: "1.5" };
  }

  async function transitionToSample(newFilename) {
    if (useElement) {
      try {
        await elementTransition(newFilename);
        return;
      } catch (err) {
        // The element could not play here: Web Audio from now on.
        console.warn("Tanpura: playing through Web Audio:", err && err.message);
        elementNote = "the element could not play: " + ((err && (err.name || err.message)) || "unknown");
        useElement = false;
        stopElement();
        mediaOn();
      }
    }
    var seq = ++transitionSeq;
    var ctx = getAudioContext();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch (_) {}
    }
    try {
      var buffer = await loadSample(newFilename);
      if (!state.isPlaying || seq !== transitionSeq) return;

      var now = ctx.currentTime;
      var fadeDuration = state.transitionSec || 1.3;

      var newSrc = ctx.createBufferSource();
      newSrc.buffer = buffer;
      newSrc.loop = true;
      newSrc.playbackRate.setValueAtTime(1.0, now);

      var newGain = ctx.createGain();
      newGain.gain.setValueAtTime(0.0001, now);
      newGain.gain.linearRampToValueAtTime(1.0, now + fadeDuration);
      newSrc._fadeGain = newGain;

      newSrc.connect(newGain);
      newGain.connect(getTargetAudioInput());
      newSrc.start(0);

      if (activeSource && activeFadeGain) {
        var oldSrc = activeSource;
        var oldGain = activeFadeGain;
        var curVol = oldGain.gain.value;
        oldGain.gain.setValueAtTime(curVol, now);
        oldGain.gain.linearRampToValueAtTime(0.0001, now + fadeDuration);
        setTimeout(function () {
          try {
            oldSrc.stop(0);
            oldSrc.disconnect();
          } catch (_) {}
        }, Math.round((fadeDuration + 0.15) * 1000));
      }

      activeSource = newSrc;
      activeFadeGain = newGain;

      applySingleStringFilter();
      updateWidgetUiState();
    } catch (err) {
      console.error("Smooth Tanpura transition error:", err);
    }
  }

  function stopActiveSource() {
    if (activeSource && activeFadeGain && audioCtx) {
      try {
        var oldSrc = activeSource;
        var oldGain = activeFadeGain;
        activeSource = null;
        activeFadeGain = null;

        var now = audioCtx.currentTime;
        var curVol = oldGain.gain.value;
        oldGain.gain.setValueAtTime(curVol, now);
        oldGain.gain.linearRampToValueAtTime(0.0001, now + 0.35);
        setTimeout(function () {
          try {
            oldSrc.stop(0);
            oldSrc.disconnect();
          } catch (_) {}
        }, 400);
      } catch (_) {}
    }
  }

  async function startTanpura() {
    if (useElement) unlockPlayers(); // in the tap that started it
    var ctx = useElement ? null : getAudioContext();
    mediaOn(); // in the tap that started it: a phone allows an element to play then
    if (ctx && ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch (_) {}
    }
    state.isPlaying = true;
    updateWidgetUiState();
    if (window.AppShell && typeof window.AppShell.syncContextualWidgets === "function") {
      window.AppShell.syncContextualWidgets();
    }
    var filename = getSampleFilename(state.pitchNote, state.firstString);
    await transitionToSample(filename);
    updateWidgetUiState();
  }

  function stopTanpura() {
    transitionSeq += 1;
    state.isPlaying = false;
    stopActiveSource();
    stopElement();
    mediaOff();
    updateWidgetUiState();
    if (window.AppShell && typeof window.AppShell.syncContextualWidgets === "function") {
      window.AppShell.syncContextualWidgets();
    }
  }

  function toggleTanpura() {
    if (state.isPlaying) {
      stopTanpura();
    } else {
      startTanpura();
    }
  }

  function setPitch(pitchInput, optFirstString) {
    var parsed = parsePitchString(pitchInput);
    var changed =
      state.pitchNote !== parsed.note ||
      (optFirstString && state.firstString !== optFirstString);
    state.pitchNote = parsed.note;
    state.pitchNum = parsed.shruti;
    if (optFirstString && (optFirstString === "Pa" || optFirstString === "Ma")) {
      state.firstString = optFirstString;
    }

    savePrefs();
    updateWidgetUiDetails();

    if (state.isPlaying && changed) {
      var filename = getSampleFilename(state.pitchNote, state.firstString);
      transitionToSample(filename);
    }
  }

  // A half step down (-1) or up (1): the player's buttons and the lock screen's track buttons.
  function stepPitch(delta) {
    var i = WESTERN_NOTES.indexOf(state.pitchNote);
    if (i < 0) i = 1;
    setPitch(WESTERN_NOTES[(((i + (Number(delta) || 0)) % 12) + 12) % 12]);
  }

  function setFirstString(s) {
    if (s !== "Pa" && s !== "Ma") return;
    if (state.firstString === s) return;
    state.firstString = s;
    savePrefs();
    updateWidgetUiDetails();
    if (state.isPlaying) {
      var filename = getSampleFilename(state.pitchNote, state.firstString);
      transitionToSample(filename);
    }
  }

  function setTransitionSpeed(lvl) {
    var val = Math.max(1, Math.min(5, lvl || 3));
    state.transitionSpeedLevel = val;
    var cfg = TRANSITION_LEVELS[val] || TRANSITION_LEVELS[3];
    state.transitionSec = cfg.duration;
    savePrefs();

    var lbl = document.getElementById("tanpuraTransitionSpeedLabel");
    if (lbl) lbl.textContent = cfg.name;
    var range = document.getElementById("tanpuraTransitionRange");
    if (range && String(range.value) !== String(val)) range.value = String(val);
  }

  function updateWidgetUiDetails() {
    var noteLabel = state.pitchNote + " (" + state.pitchNum + ")";

    var curPitchEl = document.getElementById("tanpuraCurrentPitchDisplay");
    if (curPitchEl) curPitchEl.textContent = noteLabel;

    var curNoteEl = document.getElementById("tanpuraNoteKeyBadge");
    if (curNoteEl) curNoteEl.textContent = state.pitchNote;

    var volRange = document.getElementById("tanpuraVolumeRange");
    if (volRange) volRange.value = String(state.volume);

    document.querySelectorAll(".tanpura-pitch-btn").forEach(function (btn) {
      var p = btn.getAttribute("data-pitch");
      var isActive = p === state.pitchNote || p === state.pitchNum;
      btn.classList.toggle("active", isActive);
    });

    document.querySelectorAll(".tanpura-first-str-btn").forEach(function (btn) {
      var str = btn.getAttribute("data-string");
      btn.classList.toggle("active", str === state.firstString);
    });

    var swaraNames = {
      Pa: "Pa (Pancham)",
      Ma: "Ma (Madhyam)"
    };
    var swaraBadge = document.getElementById("singleStringSwaraBadge");
    if (swaraBadge) swaraBadge.textContent = swaraNames[state.firstString] || state.firstString;

    var statusBadge = document.getElementById("singleStringStatus");
    if (statusBadge) statusBadge.textContent = state.isPlaying ? "Resonating" : "Tuned";

    var card0 = document.getElementById("stringCard0");
    if (card0) card0.classList.toggle("is-resonating", state.isPlaying);
    emitMedia();
  }

  function updateWidgetUiState() {
    var widget = getPrimaryWidget();
    if (widget) {
      widget.classList.toggle("is-playing", state.isPlaying);
      if (state.isPlaying) {
        widget.classList.add("visible");
      }
    }

    var playIcon = document.getElementById("tanpuraPlayIcon");
    var pauseIcon = document.getElementById("tanpuraPauseIcon");
    if (playIcon) playIcon.style.display = state.isPlaying ? "none" : "block";
    if (pauseIcon) pauseIcon.style.display = state.isPlaying ? "block" : "none";

    var statusEl = document.getElementById("tanpuraStatusText");
    if (statusEl) {
      statusEl.textContent = state.isPlaying ? "Drone Active" : "Tanpura";
    }

    var card0 = document.getElementById("stringCard0");
    if (card0) card0.classList.toggle("is-resonating", state.isPlaying);

    var statusBadge = document.getElementById("singleStringStatus");
    if (statusBadge) statusBadge.textContent = state.isPlaying ? "Resonating" : "Tuned";
    emitMedia();
  }

  // ---------- The phone's lock screen (Media Session, redesign R2.6) ----------
  // Phones show media controls for an audio element, not for Web Audio alone: while the drone sounds, a silent looping
  // element plays beside it, and the Media Session names the tanpura and gives play, pause, and a half step down or up
  // on the track buttons. Where a browser shows nothing for it, the tanpura plays as before.
  var keepAlive = null;
  var mediaOwned = false;

  // Ten seconds of silence (8 kHz, 8-bit WAV), made here: no file to fetch.
  function silentLoopUrl() {
    var rate = 8000;
    var samples = rate * 10;
    var buf = new ArrayBuffer(44 + samples);
    var view = new DataView(buf);
    var text = function (at, str) {
      for (var i = 0; i < str.length; i++) view.setUint8(at + i, str.charCodeAt(i));
    };
    text(0, "RIFF");
    view.setUint32(4, 36 + samples, true);
    text(8, "WAVE");
    text(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true);
    text(36, "data");
    view.setUint32(40, samples, true);
    new Uint8Array(buf, 44).fill(128);
    return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  }

  function mediaMeta() {
    if (!mediaOwned || !("mediaSession" in navigator) || typeof window.MediaMetadata !== "function") return;
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: "Tanpura · Sa = " + state.pitchNote,
        artist: "Scale " + state.pitchNum + " · first string " + state.firstString,
        album: "Bhajan Planner",
        artwork: [{ src: "/images/icons/icon-192x192.png", sizes: "192x192", type: "image/png" }]
      });
      navigator.mediaSession.playbackState = state.isPlaying ? "playing" : "paused";
    } catch (_) {}
  }

  function mediaOn() {
    if (!("mediaSession" in navigator)) return;
    try {
      // With the tanpura in an element (phones, R7.5) that element is the media; the silent one is only for Web Audio.
      if (!useElement && !keepAlive && typeof Audio === "function" && typeof Blob === "function" && window.URL && URL.createObjectURL) {
        keepAlive = new Audio(silentLoopUrl());
        keepAlive.loop = true;
      }
      if (keepAlive) {
        var played = keepAlive.play();
        if (played && typeof played.catch === "function") played.catch(function () {});
      }
      mediaOwned = true;
      var session = navigator.mediaSession;
      var handle = function (action, fn) {
        try {
          session.setActionHandler(action, fn);
        } catch (_) {}
      };
      handle("play", function () {
        startTanpura();
      });
      handle("pause", stopTanpura);
      handle("stop", stopTanpura);
      handle("previoustrack", function () {
        stepPitch(-1);
      });
      handle("nexttrack", function () {
        stepPitch(1);
      });
      mediaMeta();
    } catch (_) {}
  }

  function mediaOff() {
    if (keepAlive) {
      try {
        keepAlive.pause();
      } catch (_) {}
    }
    if (!mediaOwned) return;
    mediaOwned = false;
    try {
      // Only the tanpura's own entry (the live stream may have one of its own by now).
      var meta = navigator.mediaSession.metadata;
      if (meta && /^Tanpura/.test(meta.title || "")) navigator.mediaSession.playbackState = "paused";
    } catch (_) {}
  }

  // The app shell's now-playing bar follows the tanpura (public/js/ui/now-playing.js).
  function emitMedia() {
    mediaMeta();
    try {
      window.dispatchEvent(new CustomEvent("bp:media", { detail: { source: "tanpura" } }));
    } catch (_) {}
  }

  function syncUi() {
    updateWidgetUiDetails();
    updateWidgetUiState();
    setTransitionSpeed(state.transitionSpeedLevel);
  }

  window.BhajanTanpura = {
    __initialized: true,
    start: startTanpura,
    stop: stopTanpura,
    toggle: toggleTanpura,
    setPitch: setPitch,
    setFirstString: setFirstString,
    setTransitionSpeed: setTransitionSpeed,
    stepPitch: stepPitch,
    // The five change-over speeds' names (1 to 5): how fast a new Sa takes over.
    speedName: function (level) {
      return (TRANSITION_LEVELS[level] || TRANSITION_LEVELS[3]).name;
    },
    syncUi: syncUi,
    getState: function () {
      return Object.assign({}, state);
    },
    setVolume: function (v) {
      state.volume = Math.max(0, Math.min(1, v));
      savePrefs();
      if (masterGain && audioCtx) {
        masterGain.gain.setValueAtTime(state.volume, audioCtx.currentTime);
      }
      if (livePlayer && canFade) {
        clearInterval(livePlayer._fade);
        livePlayer.volume = state.volume;
      }
    },
    // How it sounds here: "element" (phones, R7.5) or "webaudio".
    playsThrough: function () {
      return useElement ? "element" : "webaudio";
    },
    // For the development site's player: how it sounds, and whether the phone has what its lock screen needs.
    diagnose: function () {
      var el = livePlayer;
      return {
        through: useElement ? "element" : "webaudio",
        playing: Boolean(el && !el.paused),
        seconds: el && isFinite(el.duration) ? Math.round(el.duration) : 0,
        volume: el ? Math.round(el.volume * 100) / 100 : null,
        session: "mediaSession" in navigator && Boolean(navigator.mediaSession.metadata),
        note: elementNote
      };
    }
  };

  window.playTanpuraPitch = function (pitchStr, optFirstString) {
    var parsed = parsePitchString(pitchStr);
    setPitch(parsed.note, optFirstString);

    var widget = getPrimaryWidget();
    if (widget) {
      widget.classList.add("visible");
    }

    if (!state.isPlaying || !activeSource) {
      startTanpura();
    } else {
      var filename = getSampleFilename(state.pitchNote, state.firstString);
      transitionToSample(filename);
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", syncUi);
  } else {
    syncUi();
  }
})();
