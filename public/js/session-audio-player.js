/**
 * Bhajan Planner - Universal Persistent Session Audio Player
 * Lives in the top-level Single-DOM App Shell so session recordings continue
 * uninterrupted across tab switches, Songbook searches, and detail views.
 */
(function (window) {
  "use strict";

  // Words: the page's language (window.BPI18n, js.audio.*); a bhajan's title or a singer's name is shown as it comes.
  function tr(key, params) {
    return window.BPI18n ? window.BPI18n.t(key, params) : key;
  }
  // A phrase put into the markup is escaped first.
  function attr(key) {
    return String(tr(key)).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function deityName(name) {
    return window.BPI18n && window.BPI18n.deity ? window.BPI18n.deity(name) : name;
  }
  // "2026-11-26" in the page's language; any other text as it comes.
  function dayWords(value) {
    var text = String(value || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !window.BPI18n) return text;
    return window.BPI18n.date(new Date(text + "T00:00:00"), "long");
  }

  // The bar's height, for pages shown outside the app shell (in the shell the bar lives in the player sheet: R1.1).
  function reserveBarSpace() {
    var bar = document.getElementById("stickySessionAudioBar");
    if (!bar || typeof window.requestAnimationFrame !== "function") return;
    window.requestAnimationFrame(function () {
      var h = Math.ceil(bar.getBoundingClientRect().height);
      if (h > 0) document.documentElement.style.setProperty("--sticky-audio-bar-h", h + "px");
    });
  }

  var audioElement = null;
  var currentSessionData = null;
  var stagedSessionData = null;
  var currentTimestamps = [];
  var speeds = [1.0, 1.25, 1.5, 0.75];
  var speedIndex = 0;
  var isDraggingScrubber = false;
  // Release plan S7d: a bhajan played on its own (its page's "Our recordings") stops at its end; "Repeat this bhajan"
  // plays it again from its start (the bhajan the recording is at, by its markers, when none was chosen; the whole
  // recording when it has no markers).
  var segment = null; // { start, end } in seconds
  var repeatOn = false;
  var escBound = false;
  // The recordings the player knows, by their address: a page's own (registerSession) and the ones fetched when a
  // play button of another session is pressed (release plan S4.5: the Archive and My Hub play recordings of many
  // sessions, and the markers shown were those of whichever session a page had registered).
  var knownSessions = {};

  // Release plan S4.5: the phone's lock screen and a car's display show the bhajan being sung (from the recording's
  // markers), and their previous / next buttons go to the bhajan before or after.
  var ARTWORK = [
    { src: "/images/icons/icon-192x192.png", sizes: "192x192", type: "image/png" },
    { src: "/images/icons/icon-512x512.png", sizes: "512x512", type: "image/png" }
  ];
  var mediaKey = "";
  var positionShownAt = 0;

  // The app shell's now-playing bar follows this player (public/js/ui/now-playing.js).
  function emit() {
    try {
      window.dispatchEvent(new CustomEvent("bp:media", { detail: { source: "session" } }));
    } catch (_) {}
  }

  // The controls' buttons carry data-sap (no inline handlers: redesign R1.7).
  function bindActions(root) {
    root.addEventListener("click", function (e) {
      var t = e.target && e.target.closest ? e.target.closest("[data-sap]") : null;
      if (!t || !root.contains(t)) return;
      var action = t.getAttribute("data-sap");
      if (action === "back") PlayerController.skip(-10);
      else if (action === "forward") PlayerController.skip(10);
      else if (action === "toggle") PlayerController.togglePlay();
      else if (action === "markers") PlayerController.openMarkersMenu();
      else if (action === "speed") PlayerController.cycleSpeed();
      else if (action === "repeat") PlayerController.toggleRepeat();
      else if (action === "markers-close") PlayerController.closeMarkersMenu();
    });
  }

  function formatTime(sec) {
    if (sec == null || isNaN(sec)) return "00:00";
    var total = Math.max(0, Math.floor(sec));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    var mm = (m < 10 ? "0" : "") + m;
    var ss = (s < 10 ? "0" : "") + s;
    if (h > 0) {
      var hh = (h < 10 ? "0" : "") + h;
      return hh + ":" + mm + ":" + ss;
    }
    return mm + ":" + ss;
  }

  function resolveUrl(url) {
    if (!url) return "";
    try {
      return new URL(url, window.location.href).href;
    } catch (_) {
      return url;
    }
  }

  function getOrCreateAudio() {
    if (!audioElement) {
      audioElement = new Audio();
      audioElement.preload = "none";

      audioElement.addEventListener("timeupdate", onTimeUpdate);
      audioElement.addEventListener("play", function () {
        updatePlayPauseIcon(true);
        document.body.classList.add("has-active-session-audio");
        bindMediaSessionActions();
        updateMediaSession(true);
        setPlaybackState("playing");
        emit();
      });
      audioElement.addEventListener("pause", function () {
        updatePlayPauseIcon(false);
        setPlaybackState("paused");
        emit();
      });
      audioElement.addEventListener("ended", function () {
        // Repeating a recording with no markers: the whole of it again.
        if (repeatOn && !segment) {
          audioElement.currentTime = 0;
          var again = audioElement.play();
          if (again && again.catch) again.catch(function () {});
          return;
        }
        updatePlayPauseIcon(false);
        setPlaybackState("paused");
        emit();
      });
      audioElement.addEventListener("loadedmetadata", function () {
        var durEl = document.getElementById("stickyAudioDuration");
        if (durEl) durEl.textContent = formatTime(audioElement.duration);
        var slider = document.getElementById("stickyAudioSlider");
        if (slider) slider.max = Math.floor(audioElement.duration || 0);
      });
    }
    return audioElement;
  }

  // The bhajan playing at a time: the last marker that starts at or before it (-1 before the first).
  function markerIndexAt(sec) {
    var idx = -1;
    for (var i = 0; i < currentTimestamps.length; i++) {
      if (sec >= currentTimestamps[i].start_seconds) idx = i;
      else break;
    }
    return idx;
  }

  // Where the bhajan at `sec` starts and ends, by the markers: its own end, else the next one's start, else the
  // recording's end (null without markers).
  function bhajanAround(sec) {
    var idx = markerIndexAt(sec);
    if (idx < 0) return null;
    var m = currentTimestamps[idx];
    var next = currentTimestamps[idx + 1];
    var end = Number(m.end_seconds) > m.start_seconds ? Number(m.end_seconds) : next ? next.start_seconds : (audioElement && audioElement.duration) || 0;
    return end > m.start_seconds ? { start: m.start_seconds, end: end } : null;
  }

  // The bhajan played on its own: at its end, again from its start (repeating) or a stop. Moved elsewhere (a marker,
  // the slider, the next bhajan), it is the bhajan there while repeating, else the whole recording again.
  function keepToSegment(cur) {
    if (!audioElement) return;
    if (!segment) {
      if (!repeatOn) return;
      segment = bhajanAround(cur);
      if (!segment) return;
    }
    if (cur < segment.start - 2 || cur > segment.end + 2) {
      segment = repeatOn ? bhajanAround(cur) : null;
      return;
    }
    if (cur >= segment.end - 0.3) {
      if (repeatOn) {
        audioElement.currentTime = segment.start;
      } else {
        audioElement.pause();
        segment = null;
      }
    }
  }

  function paintRepeat() {
    var btn = document.getElementById("stickyRepeatBtn");
    if (btn) btn.setAttribute("aria-pressed", repeatOn ? "true" : "false");
  }

  function setPlaybackState(state) {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state;
    } catch (_) {}
  }

  function updateMediaSession(force) {
    if (!("mediaSession" in navigator) || typeof window.MediaMetadata !== "function" || !audioElement || !audioElement.src) return;
    var marker = currentTimestamps[markerIndexAt(audioElement.currentTime)] || null;
    var session = currentSessionData || {};
    var titleEl = document.getElementById("stickyAudioTitle");
    var metaEl = document.getElementById("stickyAudioMeta");
    var title = marker ? marker.bhajan_title : (titleEl && titleEl.textContent) || session.title || tr("common.player.session");
    var artist = marker ? marker.singer_name || "" : (metaEl && metaEl.textContent) || "";
    var album = session.session_date ? tr("js.audio.sessionOn", { date: dayWords(session.session_date) }) : tr("js.audio.whole");
    var key = title + "|" + artist + "|" + album;
    if (!force && key === mediaKey) return;
    mediaKey = key;
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({ title: title, artist: artist, album: album, artwork: ARTWORK });
    } catch (_) {}
  }

  // Where the recording is, for the lock screen's progress bar (a few times a minute is enough).
  function updatePositionState(force) {
    if (!("mediaSession" in navigator) || typeof navigator.mediaSession.setPositionState !== "function" || !audioElement) return;
    var dur = audioElement.duration;
    if (!isFinite(dur) || dur <= 0) return;
    var now = Date.now();
    if (!force && now - positionShownAt < 5000) return;
    positionShownAt = now;
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: audioElement.playbackRate || 1,
        position: Math.min(dur, Math.max(0, audioElement.currentTime || 0))
      });
    } catch (_) {}
  }

  function setMediaAction(action, handler) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch (_) {}
  }

  // The lock screen's buttons act on this player (the live player sets its own when it plays).
  function bindMediaSessionActions() {
    if (!("mediaSession" in navigator)) return;
    setMediaAction("play", function () {
      if (audioElement && audioElement.paused) PlayerController.togglePlay();
    });
    setMediaAction("pause", function () {
      if (audioElement && !audioElement.paused) audioElement.pause();
    });
    setMediaAction("stop", function () {
      if (audioElement && !audioElement.paused) audioElement.pause();
    });
    setMediaAction("seekbackward", function (details) {
      PlayerController.skip(-((details && details.seekOffset) || 10));
    });
    setMediaAction("seekforward", function (details) {
      PlayerController.skip((details && details.seekOffset) || 10);
    });
    setMediaAction("seekto", function (details) {
      if (audioElement && details && isFinite(details.seekTime)) {
        audioElement.currentTime = Math.max(0, details.seekTime);
        updatePositionState(true);
      }
    });
    var hasMarkers = currentTimestamps.length > 0;
    setMediaAction("previoustrack", hasMarkers ? function () { PlayerController.previousBhajan(); } : null);
    setMediaAction("nexttrack", hasMarkers ? function () { PlayerController.nextBhajan(); } : null);
  }

  function releaseMediaSession() {
    if (!("mediaSession" in navigator)) return;
    ["play", "pause", "stop", "seekbackward", "seekforward", "seekto", "previoustrack", "nexttrack"].forEach(function (a) {
      setMediaAction(a, null);
    });
    try {
      navigator.mediaSession.metadata = null;
    } catch (_) {}
    setPlaybackState("none");
    mediaKey = "";
  }

  // The markers of a recording a page did not register: its session's published recording, when it is this one.
  function fetchSessionMarkers(date, resolvedUrl) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) || typeof fetch !== "function") return;
    fetch("/api/sessions/" + encodeURIComponent(date) + "/audio", { credentials: "same-origin", headers: { Accept: "application/json" } })
      .then(function (res) {
        return res.ok ? res.json() : null;
      })
      .then(function (json) {
        var audio = json && json.audio;
        if (!audio || resolveUrl(audio.audio_url) !== resolvedUrl) return;
        knownSessions[resolvedUrl] = audio;
        if (audioElement && audioElement.src === resolvedUrl) {
          applySessionMetadata(audio);
          onTimeUpdate();
          bindMediaSessionActions();
          updateMediaSession(true);
        }
      })
      .catch(function () {});
  }

  function speedLabel(rate) {
    return rate + "×";
  }

  function ensurePlayerBarDom() {
    if (document.getElementById("stickySessionAudioBar")) return;

    var bar = document.createElement("div");
    bar.id = "stickySessionAudioBar";
    bar.className = "sticky-audio-bar";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", tr("js.audio.region"));

    bar.innerHTML = [
      '<div class="audio-scrubber-wrap">',
      '  <span class="audio-time-label" id="stickyAudioCurrent">00:00</span>',
      `  <input type="range" class="audio-progress-slider" id="stickyAudioSlider" min="0" max="100" value="0" aria-label="${attr("js.audio.position")}">`,
      '  <span class="audio-time-label" id="stickyAudioDuration">00:00</span>',
      "</div>",
      '<div class="audio-controls-row">',
      '  <div class="audio-now-playing">',
      '    <div class="audio-track-icon">',
      '      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
      "    </div>",
      '    <div class="audio-track-details">',
      `      <h4 class="audio-track-title" id="stickyAudioTitle">${attr("common.player.session")}</h4>`,
      `      <p class="audio-track-meta" id="stickyAudioMeta">${attr("js.audio.whole")}</p>`,
      "    </div>",
      "  </div>",
      '  <div class="audio-center-buttons">',
      `    <button type="button" class="audio-ctrl-btn" data-sap="back" title="${attr("js.audio.back")}" aria-label="${attr("js.audio.back")}">`,
      '      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 4v6h6"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>',
      "    </button>",
      `    <button type="button" class="audio-play-pause-btn" id="stickyAudioPlayBtn" data-sap="toggle" title="${attr("js.audio.playPause")}" aria-label="${attr("js.audio.playPause")}">`,
      '      <span id="stickyPlayIcon">',
      '        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>',
      "      </span>",
      '      <span id="stickyPauseIcon" style="display:none;">',
      '        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>',
      "      </span>",
      "    </button>",
      `    <button type="button" class="audio-ctrl-btn" data-sap="forward" title="${attr("js.audio.forward")}" aria-label="${attr("js.audio.forward")}">`,
      '      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
      "    </button>",
      "  </div>",
      '  <div class="audio-secondary-actions">',
      `    <button type="button" class="audio-markers-btn" id="stickyMarkersBtn" data-sap="markers" title="${attr("js.audio.jump")}" aria-label="${attr("js.audio.jump")}" aria-haspopup="dialog">`,
      '      <svg class="marker-btn-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M4 6h16M4 12h16M4 18h7"/></svg>',
      `      <span id="stickyMarkersBtnText" class="marker-btn-text">${attr("js.audio.jumpMore")}</span>`,
      '      <svg class="marker-btn-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>',
      "    </button>",
      '    <select class="audio-markers-select" id="stickyMarkersSelect" style="display:none;" aria-hidden="true">',
      `      <option value="0">${attr("js.audio.jumpMore")}</option>`,
      "    </select>",
      `    <button type="button" class="audio-ctrl-btn" id="stickyRepeatBtn" data-sap="repeat" aria-pressed="false" title="${attr("js.audio.repeat")}" aria-label="${attr("js.audio.repeat")}">`,
      '      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 2l4 4-4 4"/><path d="M3 11V10a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>',
      "    </button>",
      `    <button type="button" class="audio-speed-btn" id="stickySpeedBtn" data-sap="speed" title="${attr("js.audio.speed")}" aria-label="${attr("js.audio.speed")}: 1×">1×</button>`,
      `    <button type="button" class="audio-close-bar-btn" title="${attr("js.audio.close")}" aria-label="${attr("js.audio.close")}">&times;</button>`,
      "  </div>",
      "</div>"
    ].join("\n");

    document.body.appendChild(bar);
    bindActions(bar);
    var markerSelect = document.getElementById("stickyMarkersSelect");
    if (markerSelect) {
      markerSelect.addEventListener("change", function () {
        PlayerController.onMarkerSelect(markerSelect.value);
      });
    }
    ensureMarkersModalDom();

    var closeBtn = bar.querySelector(".audio-close-bar-btn");
    if (closeBtn) {
      var handleClose = function (e) {
        if (e) {
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
        }
        PlayerController.close();
      };
      closeBtn.onclick = handleClose;
      closeBtn.addEventListener("click", handleClose);
      closeBtn.addEventListener("touchend", handleClose);
      closeBtn.addEventListener("pointerup", handleClose);
    }
    window.closeSessionAudioPlayer = function () {
      PlayerController.close();
    };

    var slider = document.getElementById("stickyAudioSlider");
    if (slider) {
      slider.addEventListener("input", function () {
        isDraggingScrubber = true;
        var curEl = document.getElementById("stickyAudioCurrent");
        if (curEl) curEl.textContent = formatTime(slider.value);
      });
      slider.addEventListener("change", function () {
        isDraggingScrubber = false;
        if (audioElement) {
          audioElement.currentTime = parseFloat(slider.value);
        }
      });
    }
  }

  function onTimeUpdate() {
    if (!audioElement || isDraggingScrubber) return;
    var cur = audioElement.currentTime;
    keepToSegment(cur);
    var dur = audioElement.duration || 0;

    var curEl = document.getElementById("stickyAudioCurrent");
    if (curEl) curEl.textContent = formatTime(cur);

    var slider = document.getElementById("stickyAudioSlider");
    if (slider && dur > 0) {
      slider.value = Math.floor(cur);
    }
    updateMediaSession(false);
    updatePositionState(false);

    if (currentTimestamps && currentTimestamps.length > 0) {
      var activeMarker = null;
      for (var i = 0; i < currentTimestamps.length; i++) {
        if (cur >= currentTimestamps[i].start_seconds) {
          activeMarker = currentTimestamps[i];
        } else {
          break;
        }
      }

      if (activeMarker) {
        var titleEl = document.getElementById("stickyAudioTitle");
        var metaEl = document.getElementById("stickyAudioMeta");
        if (titleEl && titleEl.textContent !== activeMarker.bhajan_title) {
          titleEl.textContent = activeMarker.bhajan_title;
          emit();
        }
        var metaText =
          activeMarker.singer_name + (activeMarker.deity ? " (" + activeMarker.deity + ")" : "");
        if (metaEl && metaEl.textContent !== metaText) {
          metaEl.textContent = metaText;
        }

        var selectEl = document.getElementById("stickyMarkersSelect");
        if (selectEl && selectEl.value !== String(activeMarker.start_seconds)) {
          selectEl.value = String(activeMarker.start_seconds);
        }
        var btnText = document.getElementById("stickyMarkersBtnText");
        if (btnText) {
          btnText.textContent =
            formatTime(activeMarker.start_seconds) + " - " + activeMarker.bhajan_title;
        }

        var allItems = document.querySelectorAll(".marker-item");
        for (var mi = 0; mi < allItems.length; mi++) {
          allItems[mi].classList.toggle(
            "is-active",
            allItems[mi].getAttribute("data-seconds") === String(activeMarker.start_seconds)
          );
        }
      }
    }
  }

  function ensureMarkersModalDom() {
    if (document.getElementById("audioMarkersModal")) return;

    var modal = document.createElement("div");
    modal.id = "audioMarkersModal";
    modal.className = "audio-markers-modal";
    modal.setAttribute("aria-hidden", "true");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "audioMarkersTitle");

    modal.innerHTML = [
      '<div class="audio-markers-backdrop" data-sap="markers-close"></div>',
      '<div class="audio-markers-sheet">',
      `  <div class="audio-markers-drag-handle" data-sap="markers-close" aria-label="${attr("common.close")}"></div>`,
      '  <div class="audio-markers-header">',
      '    <div class="audio-markers-title-wrap">',
      '      <div class="audio-markers-icon-pill">',
      '        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
      "      </div>",
      "      <div>",
      `        <h3 id="audioMarkersTitle" class="audio-markers-heading">${attr("js.audio.jump")}</h3>`,
      `        <p class="audio-markers-subheading">${attr("js.audio.sheetLead")}</p>`,
      "      </div>",
      "    </div>",
      `    <button type="button" class="audio-markers-close-btn" data-sap="markers-close" aria-label="${attr("common.close")}">&times;</button>`,
      "  </div>",
      '  <div class="audio-markers-search-wrap">',
      '    <svg class="markers-search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
      `    <input type="text" id="audioMarkersSearchInput" class="audio-markers-search-input" placeholder="${attr("js.audio.search")}" autocomplete="off">`,
      "  </div>",
      '  <div class="audio-markers-list" id="audioMarkersList">',
      `    <div class="markers-empty-state">${attr("js.audio.noStarts")}</div>`,
      "  </div>",
      "</div>"
    ].join("\n");

    document.body.appendChild(modal);
    bindActions(modal);
    var search = document.getElementById("audioMarkersSearchInput");
    if (search) {
      search.addEventListener("input", function () {
        PlayerController.filterMarkers(search.value);
      });
    }

    if (!escBound) {
      escBound = true;
      document.addEventListener("keydown", function (e) {
        if (e.key === "Escape") {
          var m = document.getElementById("audioMarkersModal");
          if (m && m.classList.contains("is-open")) {
            PlayerController.closeMarkersMenu();
          }
        }
      });
    }
  }

  function updatePlayPauseIcon(isPlaying) {
    var playIcon = document.getElementById("stickyPlayIcon");
    var pauseIcon = document.getElementById("stickyPauseIcon");
    if (playIcon) playIcon.style.display = isPlaying ? "none" : "inline-block";
    if (pauseIcon) pauseIcon.style.display = isPlaying ? "inline-block" : "none";
  }

  function populateMarkersDropdown(timestamps) {
    ensureMarkersModalDom();
    var selectEl = document.getElementById("stickyMarkersSelect");
    var listEl = document.getElementById("audioMarkersList");
    var btnEl = document.getElementById("stickyMarkersBtn");

    if (selectEl) {
      selectEl.innerHTML = `<option value="0">${attr("js.audio.jumpMore")}</option>`;
    }

    if (!timestamps || timestamps.length === 0) {
      if (btnEl) btnEl.style.display = "none";
      if (selectEl) selectEl.style.display = "none";
      if (listEl) {
        listEl.innerHTML = `<div class="markers-empty-state">${attr("js.audio.noStarts")}</div>`;
      }
      return;
    }

    if (btnEl) btnEl.style.display = "inline-flex";

    var items = [];
    timestamps.forEach(function (t, idx) {
      if (selectEl) {
        var opt = document.createElement("option");
        opt.value = t.start_seconds;
        opt.textContent =
          formatTime(t.start_seconds) + " - " + t.bhajan_title + " (" + t.singer_name + ")";
        selectEl.appendChild(opt);
      }

      var deityLower = (t.deity || "").toLowerCase();
      var titleLower = (t.bhajan_title || "").toLowerCase();
      var isAarti =
        deityLower === "aarti" ||
        deityLower === "aarthi" ||
        titleLower.indexOf("aarti") !== -1 ||
        titleLower.indexOf("aarthi") !== -1;
      var indexChipText = isAarti ? tr("js.audio.aarti") : "#" + (idx + 1);

      // Built with DOM calls: a title, singer or deity is text, never markup or script (audit P2.3).
      var seconds = Number(t.start_seconds) || 0;
      var item = el("div", "marker-item" + (isAarti ? " marker-item-aarti" : ""));
      item.id = "markerItem_" + seconds;
      item.setAttribute("data-seconds", String(seconds));
      item.setAttribute(
        "data-search",
        ((t.bhajan_title || "") + " " + (t.singer_name || "") + " " + (t.deity || "")).toLowerCase()
      );
      item.addEventListener("click", function () {
        PlayerController.onMarkerClick(seconds, t.bhajan_title || "", t.singer_name || "");
      });
      item.appendChild(el("span", "marker-index-chip" + (isAarti ? " marker-chip-aarti" : ""), indexChipText));
      item.appendChild(el("span", "marker-time-badge", formatTime(seconds)));
      var info = el("div", "marker-info");
      info.appendChild(el("div", "marker-title", t.bhajan_title || ""));
      var sub = el("div", "marker-sub");
      sub.appendChild(el("span", "marker-singer", t.singer_name || ""));
      if (t.deity) sub.appendChild(el("span", "marker-deity-pill" + (isAarti ? " marker-pill-aarti" : ""), deityName(t.deity)));
      info.appendChild(sub);
      item.appendChild(info);
      var action = el("div", "marker-action-wrap");
      action.innerHTML =
        '<svg class="marker-play-chevron" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>' +
        '<div class="marker-equalizer-bars"><span></span><span></span><span></span></div>'; // fixed markup
      item.appendChild(action);
      items.push(item);
    });

    if (listEl) {
      listEl.textContent = "";
      items.forEach(function (item) {
        listEl.appendChild(item);
      });
    }
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function applySessionMetadata(data) {
    currentSessionData = data;
    if (data && data.audio_url && data.timestamps && data.timestamps.length) knownSessions[resolveUrl(data.audio_url)] = data;
    currentTimestamps = (data.timestamps || []).slice().sort(function (a, b) {
      return a.start_seconds - b.start_seconds;
    });

    var titleEl = document.getElementById("stickyAudioTitle");
    var metaEl = document.getElementById("stickyAudioMeta");
    if (titleEl) titleEl.textContent = data.title || tr("common.player.session");
    if (metaEl) {
      metaEl.textContent = data.session_date ? tr("js.audio.sessionOn", { date: dayWords(data.session_date) }) : tr("js.audio.whole");
    }

    populateMarkersDropdown(currentTimestamps);
    emit();
  }

  var PlayerController = {
    init: function (data) {
      return this.registerSession(data);
    },

    /**
     * Non-destructively registers a page's session audio metadata without
     * interrupting active playback or eagerly downloading audio bytes.
     */
    registerSession: function (data) {
      if (!data || !data.audio_url) return;
      ensurePlayerBarDom();
      stagedSessionData = data;
      knownSessions[resolveUrl(data.audio_url)] = data;

      var isCurrentlyPlaying = !!(audioElement && !audioElement.paused && audioElement.src);
      if (isCurrentlyPlaying) {
        return;
      }

      applySessionMetadata(data);
    },

    loadSession: function (data) {
      return this.registerSession(data);
    },

    // optEnd: where the bhajan ends, to play just this bhajan (release plan S7d).
    playAt: function (seconds, optTitle, optSinger, optAudioUrl, optDate, optEnd) {
      if (window.LiveStreamPlayer && typeof window.LiveStreamPlayer.stop === "function") {
        try { window.LiveStreamPlayer.stop(); } catch (_) {}
      }
      ensurePlayerBarDom();
      var audio = getOrCreateAudio();

      var targetUrl = optAudioUrl || (stagedSessionData && stagedSessionData.audio_url) || (currentSessionData && currentSessionData.audio_url) || "";
      var resolvedTarget = resolveUrl(targetUrl);

      // The markers shown are this recording's: a page's own or one fetched before; another session's recording
      // starts with none and gets its own when they come (S4.5).
      var known = resolvedTarget ? knownSessions[resolvedTarget] : null;
      if (known && currentSessionData !== known) {
        applySessionMetadata(known);
      } else if (!known && resolvedTarget && (!currentSessionData || resolveUrl(currentSessionData.audio_url) !== resolvedTarget)) {
        applySessionMetadata({ audio_url: targetUrl, session_date: optDate || "", title: optTitle || "", timestamps: [] });
        if (optDate) fetchSessionMarkers(optDate, resolvedTarget);
      }

      if (resolvedTarget && audio.src !== resolvedTarget) {
        audio.src = resolvedTarget;
        try {
          audio.load();
        } catch (_) {}
      }

      var bar = document.getElementById("stickySessionAudioBar");
      if (bar) {
        bar.style.removeProperty("display");
        bar.style.removeProperty("visibility");
        bar.style.removeProperty("pointer-events");
        bar.style.display = "";
        bar.style.visibility = "";
        bar.style.pointerEvents = "";
        bar.setAttribute("aria-hidden", "false");
        void bar.offsetWidth;
        bar.classList.add("is-visible");
      }
      document.body.classList.add("has-sticky-audio-bar");
      reserveBarSpace();
      emit();

      var targetSec = Math.max(0, parseInt(seconds, 10) || 0);
      segment = Number(optEnd) > targetSec ? { start: targetSec, end: Number(optEnd) } : null;

      if (optTitle) {
        var titleEl = document.getElementById("stickyAudioTitle");
        if (titleEl) titleEl.textContent = optTitle;
      }
      if (optSinger) {
        var metaEl = document.getElementById("stickyAudioMeta");
        if (metaEl) metaEl.textContent = optSinger;
      }

      function doPlay() {
        try {
          audio.currentTime = targetSec;
        } catch (_) {}
        var playPromise = audio.play();
        if (playPromise && playPromise.catch) {
          playPromise.catch(function (e) {
            console.warn("Audio play notice:", e.message);
          });
        }
      }

      if (audio.readyState >= 1) {
        doPlay();
      } else {
        var onLoaded = function () {
          audio.removeEventListener("loadedmetadata", onLoaded);
          audio.removeEventListener("canplay", onLoaded);
          audio.removeEventListener("loadeddata", onLoaded);
          doPlay();
        };
        audio.addEventListener("loadedmetadata", onLoaded);
        audio.addEventListener("canplay", onLoaded);
        audio.addEventListener("loadeddata", onLoaded);
        try {
          audio.load();
        } catch (_) {}
      }
    },

    // "Repeat this bhajan" on the bar (release plan S7d).
    toggleRepeat: function () {
      repeatOn = !repeatOn;
      if (repeatOn && !segment && audioElement) segment = bhajanAround(audioElement.currentTime || 0);
      paintRepeat();
      return repeatOn;
    },

    togglePlay: function () {
      var audio = getOrCreateAudio();
      if (!audio.src && currentSessionData && currentSessionData.audio_url) {
        audio.src = resolveUrl(currentSessionData.audio_url);
        try {
          audio.load();
        } catch (_) {}
      }
      var bar = document.getElementById("stickySessionAudioBar");
      if (bar) {
        bar.style.removeProperty("display");
        bar.style.removeProperty("visibility");
        bar.style.removeProperty("pointer-events");
        bar.style.display = "";
        bar.style.visibility = "";
        bar.style.pointerEvents = "";
        bar.setAttribute("aria-hidden", "false");
        void bar.offsetWidth;
        bar.classList.add("is-visible");
      }
      document.body.classList.add("has-sticky-audio-bar");
      reserveBarSpace();
      emit();

      if (audio.paused) {
        if (window.LiveStreamPlayer && typeof window.LiveStreamPlayer.stop === "function") {
          try { window.LiveStreamPlayer.stop(); } catch (_) {}
        }
        var p = audio.play();
        if (p && p.catch) {
          p.catch(function (e) {
            console.warn("Audio play error:", e.message);
          });
        }
      } else {
        audio.pause();
      }
    },

    skip: function (deltaSec) {
      var audio = getOrCreateAudio();
      audio.currentTime = Math.max(
        0,
        Math.min(audio.duration || 999999, audio.currentTime + deltaSec)
      );
    },

    cycleSpeed: function () {
      speedIndex = (speedIndex + 1) % speeds.length;
      var newSpeed = speeds[speedIndex];
      var audio = getOrCreateAudio();
      audio.playbackRate = newSpeed;

      var btn = document.getElementById("stickySpeedBtn");
      if (btn) {
        btn.textContent = speedLabel(newSpeed);
        btn.setAttribute("aria-label", tr("js.audio.speed") + ": " + speedLabel(newSpeed));
      }
      updatePositionState(true);
    },

    // The bhajan before: its start, or the start of the one playing when it began more than 3 seconds ago.
    previousBhajan: function () {
      if (!audioElement || !currentTimestamps.length) return;
      var cur = audioElement.currentTime || 0;
      var idx = markerIndexAt(cur);
      var target = idx >= 0 && cur - currentTimestamps[idx].start_seconds > 3 ? idx : Math.max(0, idx - 1);
      audioElement.currentTime = currentTimestamps[target].start_seconds;
      onTimeUpdate();
      updatePositionState(true);
    },

    nextBhajan: function () {
      if (!audioElement || !currentTimestamps.length) return;
      var idx = markerIndexAt(audioElement.currentTime || 0);
      if (idx + 1 >= currentTimestamps.length) return;
      audioElement.currentTime = currentTimestamps[idx + 1].start_seconds;
      onTimeUpdate();
      updatePositionState(true);
    },

    onMarkerSelect: function (secStr) {
      var sec = parseInt(secStr, 10) || 0;
      this.playAt(sec);
    },

    openMarkersMenu: function () {
      ensureMarkersModalDom();
      var m = document.getElementById("audioMarkersModal");
      if (m) {
        m.classList.add("is-open");
        m.setAttribute("aria-hidden", "false");
        var input = document.getElementById("audioMarkersSearchInput");
        if (input) {
          input.value = "";
          this.filterMarkers("");
          setTimeout(function () {
            try {
              input.focus();
            } catch (_) {}
          }, 150);
        }
        var activeEl = document.querySelector(".marker-item.is-active");
        if (activeEl) {
          try {
            activeEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
          } catch (_) {}
        }
      }
    },

    closeMarkersMenu: function () {
      var m = document.getElementById("audioMarkersModal");
      if (m) {
        m.classList.remove("is-open");
        m.setAttribute("aria-hidden", "true");
      }
    },

    toggleMarkersSheet: function () {
      var m = document.getElementById("audioMarkersModal");
      if (m && m.classList.contains("is-open")) {
        this.closeMarkersMenu();
      } else {
        this.openMarkersMenu();
      }
    },

    onMarkerClick: function (sec, title, singer) {
      var activeUrl = currentSessionData && currentSessionData.audio_url;
      this.playAt(sec, title, singer, activeUrl);
      var btnText = document.getElementById("stickyMarkersBtnText");
      if (btnText && title) {
        btnText.textContent = formatTime(sec) + " - " + title;
      }
      this.closeMarkersMenu();
    },

    filterMarkers: function (query) {
      var q = (query || "").trim().toLowerCase();
      var items = document.querySelectorAll("#audioMarkersList .marker-item");
      var visibleCount = 0;
      for (var i = 0; i < items.length; i++) {
        var text = items[i].getAttribute("data-search") || "";
        if (!q || text.indexOf(q) !== -1) {
          items[i].style.display = "flex";
          visibleCount++;
        } else {
          items[i].style.display = "none";
        }
      }
      var listEl = document.getElementById("audioMarkersList");
      var noMatchEl = document.getElementById("audioMarkersNoMatch");
      if (visibleCount === 0 && items.length > 0) {
        if (!noMatchEl && listEl) {
          var el = document.createElement("div");
          el.id = "audioMarkersNoMatch";
          el.className = "markers-empty-state";
          el.textContent = tr("js.audio.noMatch");
          listEl.appendChild(el);
        } else if (noMatchEl) {
          noMatchEl.style.display = "block";
        }
      } else if (noMatchEl) {
        noMatchEl.style.display = "none";
      }
    },

    close: function () {
      var bar = document.getElementById("stickySessionAudioBar");
      if (bar) {
        bar.classList.remove("is-visible");
        bar.setAttribute("aria-hidden", "true");
        bar.style.setProperty("display", "none", "important");
        bar.style.setProperty("visibility", "hidden", "important");
        bar.style.setProperty("opacity", "0", "important");
        bar.style.setProperty("pointer-events", "none", "important");
        bar.style.setProperty("transform", "translateY(200%)", "important");
      }
      document.body.classList.remove("has-sticky-audio-bar");
      document.documentElement.style.removeProperty("--sticky-audio-bar-h");
      document.body.classList.remove("has-active-session-audio");
      this.closeMarkersMenu();
      segment = null;
      repeatOn = false;
      paintRepeat();
      if (audioElement) {
        try {
          audioElement.pause();
          audioElement.currentTime = 0;
          audioElement.removeAttribute("src");
          audioElement.load();
        } catch (_) {}
      }
      releaseMediaSession();
      if (window.haptics && typeof window.haptics.light === "function") {
        try { window.haptics.light(); } catch (_) {}
      }
      emit();
    },

    // What the app shell's now-playing bar shows: open (the controls are shown), playing, the title and the line under it.
    getState: function () {
      var bar = document.getElementById("stickySessionAudioBar");
      var titleEl = document.getElementById("stickyAudioTitle");
      var metaEl = document.getElementById("stickyAudioMeta");
      return {
        open: Boolean(bar && bar.classList.contains("is-visible")),
        playing: Boolean(audioElement && !audioElement.paused && !audioElement.ended),
        title: titleEl ? titleEl.textContent : "",
        meta: metaEl ? metaEl.textContent : ""
      };
    }
  };

  window.SessionAudioPlayer = PlayerController;

  window.playSessionAudioAt = function (seconds, title, singer, audioUrl) {
    PlayerController.playAt(seconds, title, singer, audioUrl);
  };

  window.playSessionAudioBtn = function (btn) {
    if (!btn) return;
    var start = parseFloat(btn.getAttribute("data-start") || "0");
    var title = btn.getAttribute("data-title") || "";
    var singer = btn.getAttribute("data-singer") || "";
    var url = btn.getAttribute("data-url") || "";
    // The session's date: on the button, or on the archive's card around it.
    var dated = btn.getAttribute("data-date") ? btn : btn.closest ? btn.closest("[data-date]") : null;
    var date = dated ? dated.getAttribute("data-date") || "" : "";
    // data-end: just this bhajan (a bhajan page's "Our recordings", release plan S7d).
    var end = parseFloat(btn.getAttribute("data-end") || "0");
    PlayerController.playAt(start, title, singer, url, date, end > start ? end : 0);
  };
})(window);
