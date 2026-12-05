/* The now-playing bar and the player sheet (redesign R1.1): one place for what plays in the app — the live stream,
   a session recording or the tanpura — on every tab.
   - The players keep their engines (live-stream-player.js, session-audio-player.js, tanpura.js); each sends "bp:media"
     when its state changes, and this file shows the source that matters most: what plays (live first, then a
     recording, then the tanpura), else the live stream while it is on, else an open recording, else the tanpura on a
     page about singing (the Songbook, a bhajan, Mark), where it waits to be played.
   - The bar's button plays and pauses that source; the bar itself opens the player sheet, which holds the players' own
     controls (the live stream's and the recording's moved here from where each player builds them; the tanpura's
     player is the sheet's own since R2.6) with the source shown first.
   - The router tells which page shows (BPNowPlaying.setContext), for the tanpura's waiting place. */
(function () {
  "use strict";

  // A phrase in the page's language (multilingual module: public/js/ui/i18n.js, loaded before this file).
  function t(key, params) {
    return window.BPI18n ? window.BPI18n.t(key, params) : key;
  }

  // The tanpura's first string (Pa or Ma) as the page's language writes it (term.swara.*).
  function swara(name) {
    var n = name || "Pa";
    return window.BPI18n && window.BPI18n.term ? window.BPI18n.term("swara", n) : n;
  }

  var doc = document;
  var context = "/";
  var scheduled = false;
  var shown = null; // the source the bar shows
  // A source a page asked the sheet for by name (Home's Tanpura tile: data-source="tanpura"), shown while it is open.
  var asked = null;

  var ICONS = { live: "live", session: "headphones", tanpura: "tanpura" };
  var TONES = { live: "sd-tone-devi", session: "sd-tone-krishna", tanpura: "sd-tone-sai" };

  function $(id) {
    return doc.getElementById(id);
  }

  function safe(fn) {
    try {
      return fn();
    } catch (_) {
      return null;
    }
  }

  function musicPage() {
    return /^\/(master-bank|submit-form|bhajan\/)/.test(context);
  }

  function sources() {
    var list = [];
    var live = safe(function () {
      return window.LiveStreamPlayer && window.LiveStreamPlayer.getState();
    });
    if (live && live.isLive) {
      var ns = live.nowSinging || null;
      var sub = live.canListen === false
        ? t("js.player.signInToListen")
        : ns && ns.singerName
          ? t("js.player.singerLive", { name: ns.singerName })
          : t("js.player.liveTapPlay");
      list.push({ key: "live", playing: Boolean(live.isPlaying), title: (ns && ns.title) || live.title || t("js.player.liveBhajans"), sub: sub });
    }
    var session = safe(function () {
      return window.SessionAudioPlayer && window.SessionAudioPlayer.getState && window.SessionAudioPlayer.getState();
    });
    if (session && session.open) {
      list.push({ key: "session", playing: Boolean(session.playing), title: session.title || t("common.player.session"), sub: session.meta || t("common.player.session") });
    }
    var tanpura = safe(function () {
      return window.BhajanTanpura && window.BhajanTanpura.getState();
    });
    if (tanpura && (tanpura.isPlaying || musicPage() || asked === "tanpura")) {
      list.push({
        key: "tanpura",
        playing: Boolean(tanpura.isPlaying),
        title: t("js.player.tanpuraTitle", { string: swara(tanpura.firstString) }),
        sub: t(tanpura.isPlaying ? "js.player.scale" : "js.player.scaleTapPlay", { num: tanpura.pitchNum || "", note: tanpura.pitchNote || "" })
      });
    }
    return list;
  }

  function pick(list) {
    for (var i = 0; i < list.length; i++) if (list[i].playing) return list[i];
    return list[0] || null;
  }

  function setIcon(svgHost, name) {
    var use = svgHost && svgHost.querySelector("use");
    if (!use) return;
    var href = use.getAttribute("href") || "";
    use.setAttribute("href", href.replace(/#[a-z0-9-]+$/, "#" + name));
  }

  // The players build their controls when first needed; they belong in the player sheet.
  function adoptControls() {
    var moves = [
      ["stickyLiveStreamBar", "sdPlayerLive"],
      ["stickySessionAudioBar", "sdPlayerSession"],
      ["audioMarkersModal", "sdPlayerSession"]
    ];
    for (var i = 0; i < moves.length; i++) {
      var el = $(moves[i][0]);
      var slot = $(moves[i][1]);
      if (el && slot && el.parentNode !== slot) slot.appendChild(el);
    }
  }

  function render() {
    scheduled = false;
    adoptControls();
    var bar = $("sdNowPlaying");
    if (!bar) return;
    var list = sources();
    var src = pick(list);
    shown = src;
    var root = doc.documentElement;
    if (!src) {
      bar.hidden = true;
      root.classList.remove("has-now-playing");
      renderSheet(list, null);
      return;
    }
    bar.hidden = false;
    root.classList.add("has-now-playing");
    bar.classList.toggle("is-playing", src.playing);
    bar.setAttribute("data-source", src.key);
    var art = $("sdNowPlayingArt");
    if (art) {
      art.className = "sd-nowplaying__art " + TONES[src.key];
      setIcon(art, ICONS[src.key]);
    }
    var dot = $("sdNowPlayingDot");
    if (dot) dot.hidden = src.key !== "live";
    var title = $("sdNowPlayingTitle");
    if (title) title.textContent = src.title;
    var sub = $("sdNowPlayingSub");
    if (sub) sub.textContent = src.sub;
    var toggle = $("sdNowPlayingToggle");
    if (toggle) {
      var verb = src.playing ? (src.key === "live" ? "js.player.stopThis" : "js.player.pauseThis") : "js.player.playThis";
      toggle.setAttribute("aria-label", t(verb, { title: src.title }));
      var play = toggle.querySelector(".sd-shell-np__play");
      var pause = toggle.querySelector(".sd-shell-np__pause");
      if (play) play.hidden = src.playing;
      if (pause) pause.hidden = !src.playing;
    }
    renderSheet(list, src);
  }

  // The sheet shows the controls of every source that can show, the one in the bar first.
  function renderSheet(list, first) {
    var slots = { live: $("sdPlayerLive"), session: $("sdPlayerSession"), tanpura: $("sdPlayerTanpura") };
    var keys = list.map(function (s) {
      return s.key;
    });
    Object.keys(slots).forEach(function (key) {
      if (slots[key]) slots[key].hidden = keys.indexOf(key) < 0;
    });
    var sheet = $("sdPlayerSheet");
    if (!sheet) return;
    if (first && slots[first.key] && slots[first.key].previousElementSibling !== sheet.querySelector(".sd-sheet__head")) {
      sheet.insertBefore(slots[first.key], sheet.querySelector(".sd-sheet__head").nextSibling);
    }
    var title = $("sdPlayerTitle");
    if (title) title.textContent = first ? first.title : t("js.player.nothing");
    if (!list.length && sheet.open && window.BPUI) window.BPUI.closeSheet(sheet);
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    (window.requestAnimationFrame || setTimeout)(render);
  }

  function toggle() {
    if (!shown) return;
    if (shown.key === "live" && window.LiveStreamPlayer) window.LiveStreamPlayer.togglePlay();
    else if (shown.key === "session" && window.SessionAudioPlayer) window.SessionAudioPlayer.togglePlay();
    else if (shown.key === "tanpura" && window.BhajanTanpura) window.BhajanTanpura.toggle();
    schedule();
  }

  function openSheet(opener, want) {
    asked = want === "tanpura" ? want : null;
    render();
    var sheet = $("sdPlayerSheet");
    if (sheet && window.BPUI) window.BPUI.openSheet(sheet, opener);
  }

  window.addEventListener("bp:media", schedule);
  var playerSheet = $("sdPlayerSheet");
  if (playerSheet) {
    playerSheet.addEventListener("close", function () {
      if (!asked) return;
      asked = null;
      schedule();
    });
  }
  if (window.BPUI) {
    window.BPUI.on("player-toggle", toggle);
    window.BPUI.on("player-open", function (el) {
      openSheet(el, el && el.getAttribute ? el.getAttribute("data-source") : null);
    });
  }

  window.BPNowPlaying = {
    // The page the shell shows (its path): the tanpura waits on pages about singing.
    setContext: function (path) {
      context = String(path || "/").toLowerCase();
      schedule();
    },
    refresh: schedule,
    // open(opener, "tanpura"): the sheet with the tanpura's controls, even where it does not wait (Home).
    open: openSheet,
    getState: function () {
      return { shown: shown ? shown.key : null, playing: Boolean(shown && shown.playing), sources: sources().map(function (s) { return s.key; }) };
    }
  };

  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", schedule);
  else schedule();
})();
