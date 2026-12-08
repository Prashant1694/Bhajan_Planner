/**
 * Bhajan Planner - Persistent Devotee Live Audio Player
 * Lives at top-level App Shell so live bhajan audio continues uninterrupted
 * while devotees switch tabs, read lyrics, or lock their phone screen.
 *
 * Keeping it playing (audit P3.4): "wantPlaying" is the listener's wish (Play until Stop); the audio
 * connection under it can end, fail or stall and is replaced without the listener doing anything:
 *  - the server ends each answer before Railway's 15-minute limit: the player reconnects at once, and the
 *    listener id (lid) makes the server continue from the very byte the last answer ended at;
 *  - an error: the status is checked first (stream over? sign-in needed?), then a retry after 2 to 30 s;
 *  - no progress for 15 s: the source is loaded again;
 *  - the stream goes offline (the app restarting): it resumes by itself if back within 3 minutes.
 */
(function (window, document) {
  "use strict";

  // Words: the page's language (window.BPI18n, js.live.*); the stream's title and a singer's name are shown as they come.
  const tr = (key, params) => (window.BPI18n ? window.BPI18n.t(key, params) : key);
  // A phrase put into the markup is escaped first.
  const attr = (key) =>
    String(tr(key)).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const listening = (who) => {
    const n = currentState.listenerCount || 0;
    return tr("js.live.listening", { count: n, n: window.BPI18n && window.BPI18n.number ? window.BPI18n.number(n) : String(n), who });
  };

  let liveAudio = null;
  let currentState = {
    isLive: false,
    title: "",
    bitrateKbps: 128,
    accessMode: "public",
    canListen: true,
    nowSinging: null,
    listenerCount: 0
  };
  let userDismissedBar = false;
  // What the play button shows: the listener wants the stream (it may be reconnecting underneath).
  let isPlaying = false;
  let wantPlaying = false;
  let resumeUntil = 0;
  let retryAttempt = 0;
  let reconnectTimer = null;
  let stallTimer = null;
  let lastProgressAt = 0;
  let lastCurrentTime = 0;
  let ownPause = false;
  let checking = false;
  let sse = null;
  let sseRetryTimer = null;
  let sseRetries = 0;
  let statusPollTimer = null;
  const STATUS_POLL_MS = 60000;
  const STALL_MS = 15000;
  const RESUME_AFTER_OFFLINE_MS = 3 * 60 * 1000;
  const LISTENER_ID = makeListenerId();

  function makeListenerId() {
    const bytes = new Uint8Array(12);
    try {
      window.crypto.getRandomValues(bytes);
    } catch {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return "p" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  // 2 s, 4 s, 8 s ... up to 30 s, each somewhere in its upper half so phones in one hall do not retry together.
  // The app shell's now-playing bar follows this player (public/js/ui/now-playing.js).
  function emit() {
    try {
      window.dispatchEvent(new CustomEvent("bp:media", { detail: { source: "live" } }));
    } catch {
      // ignore
    }
  }

  function retryDelayMs(attempt) {
    const base = Math.min(30000, 2000 * Math.pow(2, Math.max(0, attempt)));
    return Math.round(base * (0.5 + Math.random() * 0.5));
  }

  function ensureLiveBarDom() {
    if (document.getElementById("stickyLiveStreamBar")) return;

    const bar = document.createElement("div");
    bar.id = "stickyLiveStreamBar";
    bar.className = "sticky-live-bar";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", tr("js.live.region"));

    bar.innerHTML = [
      '<div class="live-bar-row">',
      '  <div class="live-bar-info">',
      `    <span class="live-bar-badge"><span class="shell-live-dot"></span> ${attr("common.live.badge")} <span id="liveBarBitrate">128k</span></span>`,
      '    <div class="live-bar-text">',
      `      <h4 class="live-bar-title" id="liveBarTitle">${attr("js.player.liveBhajans")}</h4>`,
      `      <p class="live-bar-sub" id="liveBarSub">${attr("js.live.tapPlay")}</p>`,
      "    </div>",
      "  </div>",
      '  <div class="live-bar-actions">',
      `    <button type="button" class="live-lyrics-btn" id="liveBarLyricsBtn" style="display:none;">${attr("js.live.lyrics")}</button>`,
      '    <div class="live-vol-wrap">',
      `      <input type="range" class="live-vol-range" id="liveBarVol" min="0" max="100" value="95" aria-label="${attr("js.live.volume")}">`,
      "    </div>",
      `    <button type="button" class="live-play-btn" id="liveBarPlayBtn" aria-label="${attr("js.live.playStop")}" title="${attr("js.live.playStop")}">`,
      '      <span id="livePlayIcon"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg></span>',
      '      <span id="liveStopIcon" style="display:none;"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg></span>',
      "    </button>",
      `    <button type="button" class="live-close-btn" id="liveBarCloseBtn" aria-label="${attr("js.live.hide")}" title="${attr("js.live.hide")}">&times;</button>`,
      "  </div>",
      "</div>"
    ].join("\n");

    document.body.appendChild(bar);

    const playBtn = document.getElementById("liveBarPlayBtn");
    if (playBtn) playBtn.onclick = togglePlay;

    const closeBtn = document.getElementById("liveBarCloseBtn");
    if (closeBtn) {
      closeBtn.onclick = function () {
        stopPlayback();
        userDismissedBar = true;
        hideBarDom();
      };
    }

    const volEl = document.getElementById("liveBarVol");
    if (volEl) {
      volEl.oninput = function () {
        if (liveAudio) liveAudio.volume = Math.max(0, Math.min(1, Number(this.value) / 100));
      };
    }

    const lyricsBtn = document.getElementById("liveBarLyricsBtn");
    if (lyricsBtn) lyricsBtn.onclick = openNowSingingLyrics;
  }

  function showBarDom() {
    ensureLiveBarDom();
    const bar = document.getElementById("stickyLiveStreamBar");
    if (bar) {
      bar.classList.add("is-visible");
      bar.setAttribute("aria-hidden", "false");
    }
  }

  function hideBarDom() {
    const bar = document.getElementById("stickyLiveStreamBar");
    if (bar) {
      bar.classList.remove("is-visible");
      bar.setAttribute("aria-hidden", "true");
    }
  }

  function updatePlayButtonUi() {
    const pIcon = document.getElementById("livePlayIcon");
    const sIcon = document.getElementById("liveStopIcon");
    if (pIcon) pIcon.style.display = isPlaying ? "none" : "inline-flex";
    if (sIcon) sIcon.style.display = isPlaying ? "inline-flex" : "none";

    const pill = document.getElementById("shellLivePill");
    if (pill) {
      pill.classList.toggle("is-playing", isPlaying);
    }
    emit();
  }

  function updateMediaSession() {
    if (!("mediaSession" in navigator)) return;
    try {
      const ns = currentState.nowSinging;
      const title = ns && ns.title ? ns.title : currentState.title || tr("js.player.liveBhajans");
      const artist = ns && ns.singerName ? tr("js.live.singing", { name: ns.singerName }) : tr("common.orgName");
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title,
        artist,
        album: tr("js.live.album"),
        artwork: [
          { src: "/images/icons/icon-192x192.png", sizes: "192x192", type: "image/png" },
          // A phone's lock screen and a car's display want the large one (release plan S4.9).
          { src: "/images/icons/icon-512x512.png", sizes: "512x512", type: "image/png" }
        ]
      });
      navigator.mediaSession.setActionHandler("play", startPlayback);
      navigator.mediaSession.setActionHandler("pause", stopPlayback);
      navigator.mediaSession.setActionHandler("stop", stopPlayback);
      // The recordings player's buttons (seek, previous / next bhajan) do not act on a live stream.
      ["seekbackward", "seekforward", "seekto", "previoustrack", "nexttrack"].forEach((action) => {
        try {
          navigator.mediaSession.setActionHandler(action, null);
        } catch {
          // a browser without that action
        }
      });
    } catch {
      // ignore
    }
  }

  function renderStateUi() {
    const pill = document.getElementById("shellLivePill");
    if (pill) {
      pill.style.display = currentState.isLive ? "inline-flex" : "none";
      const pillLabel = document.getElementById("shellLivePillLabel");
      if (pillLabel) {
        // Fixed markup; the words are escaped.
        pillLabel.innerHTML = isPlaying
          ? `${attr("common.live.badge")}<span class="shell-live-pill-state"> · ${attr("js.live.playing")}</span>`
          : attr("common.live.badge");
      }
    }
    // The app bar may style itself while a stream is live.
    const header = document.getElementById("shellTopHeader");
    if (header) header.classList.toggle("is-live", Boolean(currentState.isLive));

    if (!currentState.isLive) {
      // The audio stops; a listener who wanted it gets it back by itself if the stream returns soon.
      if (liveAudio && !liveAudio.paused) releaseAudio();
      hideBarDom();
      emit();
      return;
    }

    if (document.getElementById("stickyLiveStreamBar") || !userDismissedBar) {
      ensureLiveBarDom();
    }

    const bitrateEl = document.getElementById("liveBarBitrate");
    if (bitrateEl) bitrateEl.textContent = `${currentState.bitrateKbps || 128}k`;

    const titleEl = document.getElementById("liveBarTitle");
    const subEl = document.getElementById("liveBarSub");
    const lyricsBtn = document.getElementById("liveBarLyricsBtn");

    const ns = currentState.nowSinging;
    if (titleEl) {
      titleEl.textContent = ns && ns.title ? ns.title : currentState.title || tr("js.player.liveBhajans");
    }
    if (subEl) {
      if (currentState.canListen === false) {
        subEl.textContent = tr("js.player.signInToListen");
      } else if (currentState.sourceState === "waiting" || currentState.sourceState === "stalled") {
        // The hall's sound dropped (its connection, or the studio's audio): said, not silence (release plan S4.1).
        subEl.textContent = tr("js.live.waitingHall");
      } else if (ns && ns.singerName) {
        subEl.textContent = listening(ns.singerName);
      } else {
        subEl.textContent = listening(currentState.title || tr("js.live.session"));
      }
    }
    if (lyricsBtn) {
      if (ns && ns.masterId) {
        lyricsBtn.style.display = "inline-flex";
        lyricsBtn.setAttribute("data-master-id", String(ns.masterId));
      } else {
        lyricsBtn.style.display = "none";
      }
    }

    updatePlayButtonUi();
    if (isPlaying) updateMediaSession();
    emit();
  }

  function goToSignIn() {
    if (window.AppShell && typeof window.AppShell.navigate === "function") {
      window.AppShell.navigate("/singer/login");
    } else {
      window.location.href = "/singer/login";
    }
  }

  function ensureAudio() {
    if (liveAudio) return liveAudio;
    liveAudio = new Audio();
    liveAudio.preload = "none";
    liveAudio.addEventListener("playing", function () {
      retryAttempt = 0;
      lastProgressAt = Date.now();
      isPlaying = true;
      updatePlayButtonUi();
      renderStateUi();
      syncConnections();
    });
    liveAudio.addEventListener("timeupdate", function () {
      if (liveAudio.currentTime !== lastCurrentTime) {
        lastCurrentTime = liveAudio.currentTime;
        lastProgressAt = Date.now();
      }
    });
    // A pause the listener made (the phone's media controls, unplugged earphones) is a stop; the end of an
    // answer, or a pause of our own, is not.
    liveAudio.addEventListener("pause", function () {
      if (ownPause || liveAudio.ended) return;
      stopPlayback();
    });
    // The server ended this answer (at 14 minutes, or the stream ended): continue at once if still live.
    liveAudio.addEventListener("ended", function () {
      if (!wantPlaying) return;
      if (currentState.isLive) connectAudio();
      else checkAndRetry();
    });
    liveAudio.addEventListener("error", function () {
      if (wantPlaying) checkAndRetry();
    });
    return liveAudio;
  }

  // A new answer from the server, continuing where the last one ended.
  function connectAudio() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const audio = ensureAudio();
    const volEl = document.getElementById("liveBarVol");
    if (volEl) audio.volume = Math.max(0, Math.min(1, Number(volEl.value) / 100));
    lastProgressAt = Date.now();
    lastCurrentTime = 0;
    audio.src = `/api/live-stream/audio?lid=${LISTENER_ID}&t=${Date.now()}`;
    const playPromise = audio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch(() => {
        // Not allowed to play without a tap (or it failed): the listener presses Play again.
        if (wantPlaying && audio.paused && !audio.error) stopPlayback();
      });
    }
  }

  // The audio element is stopped and emptied; the listener's wish stays as it is.
  function releaseAudio() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (!liveAudio) return;
    ownPause = true;
    try {
      liveAudio.pause();
      liveAudio.removeAttribute("src");
      liveAudio.load();
    } catch {
      // ignore
    }
    ownPause = false;
  }

  // After an error: is the stream still on, and may this device listen? Then try again a little later.
  async function checkAndRetry() {
    if (checking || reconnectTimer) return;
    checking = true;
    let next = null;
    try {
      const res = await fetch("/api/live-stream/status", { credentials: "same-origin" });
      if (res.ok) next = await res.json();
    } catch {
      next = null;
    }
    checking = false;
    if (!wantPlaying) return;
    if (next) handleIncomingState(next, false);
    if (!wantPlaying) return;
    if (next && next.isLive && next.canListen === false) {
      // A stream for signed-in singers: no retrying, the bar says to sign in.
      stopPlayback();
      return;
    }
    if (next && !next.isLive) {
      releaseAudio();
      return; // handleIncomingState resumes when it comes back
    }
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      if (wantPlaying && currentState.isLive) connectAudio();
    }, retryDelayMs(retryAttempt++));
  }

  // No progress for 15 s while it should be playing: load the source again.
  function startStallWatch() {
    if (stallTimer) return;
    stallTimer = setInterval(function () {
      if (!wantPlaying || !currentState.isLive || !liveAudio || reconnectTimer || checking) return;
      if (Date.now() - lastProgressAt > STALL_MS) connectAudio();
    }, 5000);
  }

  function stopStallWatch() {
    if (stallTimer) clearInterval(stallTimer);
    stallTimer = null;
  }

  function startPlayback() {
    if (!currentState.isLive) return;
    if (currentState.canListen === false) {
      goToSignIn();
      return;
    }

    if (window.SessionAudioPlayer && typeof window.SessionAudioPlayer.close === "function") {
      try {
        window.SessionAudioPlayer.close();
      } catch {
      // ignore
    }
    }

    showBarDom();
    wantPlaying = true;
    resumeUntil = 0;
    retryAttempt = 0;
    isPlaying = true;
    connectAudio();
    startStallWatch();
    updateMediaSession();
    renderStateUi();
    syncConnections();
  }

  function stopPlayback() {
    wantPlaying = false;
    resumeUntil = 0;
    isPlaying = false;
    stopStallWatch();
    releaseAudio();
    updatePlayButtonUi();
    renderStateUi();
    syncConnections();
  }

  function togglePlay() {
    if (isPlaying) {
      stopPlayback();
    } else {
      startPlayback();
    }
  }

  function openNowSingingLyrics() {
    const ns = currentState.nowSinging;
    if (!ns || !ns.masterId) return;
    const url = `/bhajan/${ns.masterId}`;
    if (window.AppShell && typeof window.AppShell.navigate === "function") {
      window.AppShell.navigate(url);
    } else {
      window.location.href = url;
    }
  }

  // One place for every status update (status fetch, poll, event stream).
  function handleIncomingState(nextState, autoOpenIfRequested) {
    if (!nextState) return;
    const becameLive = !currentState.isLive && Boolean(nextState.isLive);
    const wentOffline = currentState.isLive && !nextState.isLive;
    currentState = Object.assign({}, currentState, nextState);
    if (becameLive) userDismissedBar = false;
    if (wentOffline && wantPlaying) {
      // Perhaps the app is restarting: back within 3 minutes, and it plays on by itself.
      resumeUntil = Date.now() + RESUME_AFTER_OFFLINE_MS;
      releaseAudio();
    }
    if (!currentState.isLive && wantPlaying && resumeUntil && Date.now() > resumeUntil) {
      stopPlayback();
    }
    if (becameLive && wantPlaying && Date.now() <= resumeUntil && currentState.canListen !== false) {
      resumeUntil = 0;
      connectAudio();
    }
    if (currentState.isLive && (autoOpenIfRequested || !userDismissedBar)) {
      showBarDom();
    }
    renderStateUi();
    if (autoOpenIfRequested && currentState.isLive && !isPlaying) {
      startPlayback();
    }
    syncConnections();
  }

  // The event stream stays open only while a stream is live and the page is visible (or the audio
  // is playing, so the lock screen keeps the singer's name). An event stream on every page, kept
  // open even in the back/forward cache, used up the browser's six connections to the server and
  // froze navigation for up to a minute. Otherwise a visible page asks for the status once a minute.
  function wantEvents() {
    // While a listener waits for the stream to come back, the event stream tells it when.
    return (Boolean(currentState.isLive) || (wantPlaying && Date.now() <= resumeUntil)) &&
      (document.visibilityState === "visible" || isPlaying);
  }

  function openEvents() {
    if (sse || sseRetryTimer || typeof EventSource !== "function") return;
    const source = new EventSource("/api/live-stream/events");
    sse = source;
    source.addEventListener("open", function () {
      sseRetries = 0;
    });
    source.addEventListener("status", function (ev) {
      try {
        handleIncomingState(JSON.parse(ev.data), false);
      } catch {
      // ignore
    }
    });
    // The browser reopens a dropped event stream by itself, but not one the server answered with an error: a restart
    // of the app behind Railway's proxy answers 502, and the stream stayed closed for the rest of the session
    // (release plan S4.1). Then the status is asked for again, later each time, and the stream reopened from there.
    source.addEventListener("error", function () {
      if (sse !== source || source.readyState !== 2) return; // 2: EventSource.CLOSED
      sse = null;
      const wait = Math.min(30000, 2000 * Math.pow(2, Math.min(sseRetries, 4)));
      sseRetries += 1;
      sseRetryTimer = setTimeout(function () {
        sseRetryTimer = null;
        refreshStatus(false);
      }, wait);
    });
  }

  function closeEvents() {
    if (sseRetryTimer) {
      clearTimeout(sseRetryTimer);
      sseRetryTimer = null;
    }
    if (!sse) return;
    try {
      sse.close();
    } catch {
      // ignore
    }
    sse = null;
  }

  function stopStatusPoll() {
    if (statusPollTimer) clearInterval(statusPollTimer);
    statusPollTimer = null;
  }

  function syncConnections() {
    if (wantEvents()) {
      stopStatusPoll();
      openEvents();
      return;
    }
    closeEvents();
    if (!currentState.isLive && document.visibilityState === "visible") {
      if (!statusPollTimer) statusPollTimer = setInterval(() => refreshStatus(false), STATUS_POLL_MS);
    } else {
      stopStatusPoll();
    }
  }

  async function refreshStatus(autoOpen) {
    try {
      const res = await fetch("/api/live-stream/status", { credentials: "same-origin" });
      if (res.ok) {
        handleIncomingState(await res.json(), autoOpen);
        return;
      }
    } catch {
      // ignore
    }
    syncConnections();
  }

  async function initLivePlayer() {
    const params = new URLSearchParams(window.location.search || "");
    const wantsAutoLive = params.get("live") === "1";

    await refreshStatus(wantsAutoLive);

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") refreshStatus(false);
      else syncConnections();
    });
    // Leaving the page (or entering the back/forward cache) releases the connection; coming back
    // from that cache catches up.
    window.addEventListener("pagehide", function () {
      closeEvents();
      stopStatusPoll();
    });
    window.addEventListener("pageshow", function (ev) {
      if (ev.persisted) refreshStatus(false);
    });

    const pill = document.getElementById("shellLivePill");
    if (pill) {
      pill.onclick = function () {
        userDismissedBar = false;
        showBarDom();
        togglePlay();
      };
    }
  }

  window.LiveStreamPlayer = {
    openBar: function () {
      userDismissedBar = false;
      showBarDom();
      renderStateUi();
    },
    togglePlay,
    play: startPlayback,
    stop: stopPlayback,
    openLyrics: openNowSingingLyrics,
    getState: function () {
      return Object.assign({}, currentState, { isPlaying });
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initLivePlayer);
  } else {
    initLivePlayer();
  }
})(window, document);
