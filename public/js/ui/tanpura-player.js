/* The tanpura's player (redesign R2.6): the controls in the app's player sheet (views/partials/sd-tanpura.ejs) for the
   engine in public/js/tanpura.js. Tap a note on the dial, or a half step down or up; play and pause; the first string
   (Pa or Ma); how slowly a new Sa takes over; the volume. The dial is one radio group: the arrow keys move round it.
   It follows the engine's "bp:media" events, so it shows a pitch chosen anywhere (a bhajan's Tanpura button, Mark's
   "hear Sa"). Words: the page's language (js.tanpura.*; Sa, Pa and Ma through the swara terms). */
(function () {
  "use strict";

  // (Not "t": the engine is "t" in the functions below.)
  function tr(key, params) {
    return window.BPI18n ? window.BPI18n.t(key, params) : key;
  }
  function swara(name) {
    return window.BPI18n && window.BPI18n.term ? window.BPI18n.term("swara", name) : name;
  }
  function speedName(level) {
    return tr("js.tanpura.speed" + (Number(level) || 3));
  }

  var root = document.querySelector("[data-tanpura-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  var notes = Array.prototype.slice.call(root.querySelectorAll(".sd-tanpura__note"));
  var scheduled = false;
  var lastNote = "";

  function engine() {
    return window.BhajanTanpura || null;
  }

  function part(name) {
    return root.querySelector('[data-tp="' + name + '"]');
  }

  function render() {
    scheduled = false;
    var t = engine();
    if (!t) return;
    var s = t.getState();
    root.classList.toggle("is-playing", Boolean(s.isPlaying));
    notes.forEach(function (btn) {
      var on = btn.getAttribute("data-note") === s.pitchNote;
      btn.setAttribute("aria-checked", on ? "true" : "false");
      btn.tabIndex = on ? 0 : -1;
    });
    part("note").textContent = s.pitchNote;
    part("scale").textContent = tr("js.mark.scale", { scale: s.pitchNum });
    part("first").textContent = swara(s.firstString);
    if (lastNote && lastNote !== s.pitchNote) part("said").textContent = tr("js.tanpura.said", { note: s.pitchNote, scale: s.pitchNum });
    lastNote = s.pitchNote;
    root.querySelectorAll('input[name="tpFirst"]').forEach(function (input) {
      input.checked = input.value === s.firstString;
    });
    var speed = root.querySelector("#tpSpeed");
    if (speed && document.activeElement !== speed) speed.value = String(s.transitionSpeedLevel);
    part("speed").textContent = speedName(s.transitionSpeedLevel);
    var volume = root.querySelector("#tpVolume");
    if (volume && document.activeElement !== volume) volume.value = String(s.volume);
    var play = root.querySelector('[data-tp-action="toggle"]');
    if (play) {
      play.setAttribute("aria-pressed", s.isPlaying ? "true" : "false");
      play.setAttribute("aria-label", s.isPlaying ? tr("js.tanpura.pause") : tr("js.tanpura.play"));
    }
    showDiagnosis(t, s);
  }

  // The development site only (its theme switch marks it): how the tanpura sounds on this phone, so a screenshot says
  // why the lock screen shows it or not (R7.5 follow-up).
  var DEV = Boolean(document.querySelector('meta[name="bp-theme-switch"][content="1"]'));
  var diagTimer = null;
  // i18n: English from here (a check for the development site only).
  function showDiagnosis(t, s) {
    var line = part("diag");
    if (!DEV || !line || typeof t.diagnose !== "function") return;
    var d = t.diagnose();
    line.hidden = false;
    line.textContent =
      "Lock screen check: " +
      (d.through === "element"
        ? "through the audio element, " + (d.playing ? "playing" : "not playing") + (d.seconds ? ", a " + d.seconds + " s loop" : "") + (d.volume !== null ? ", volume " + d.volume : "")
        : "through Web Audio" + (d.note ? " (" + d.note + ")" : "")) +
      (d.session ? "; the lock screen has its title." : "; no lock-screen title.");
    clearTimeout(diagTimer);
    if (s.isPlaying) diagTimer = setTimeout(schedule, 1500);
  }
  // i18n: English ends here.

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    (window.requestAnimationFrame || setTimeout)(render);
  }

  function choose(note, focus) {
    var t = engine();
    if (!t || !note) return;
    t.setPitch(note);
    render();
    if (focus) {
      var btn = root.querySelector('.sd-tanpura__note[data-note="' + note.replace(/[^A-G#]/g, "") + '"]');
      if (btn) btn.focus();
    }
  }

  root.addEventListener("click", function (e) {
    var t = engine();
    if (!t) return;
    var note = e.target.closest(".sd-tanpura__note");
    if (note && root.contains(note)) {
      choose(note.getAttribute("data-note"), false);
      return;
    }
    var btn = e.target.closest("[data-tp-action]");
    if (!btn || !root.contains(btn)) return;
    if (btn.getAttribute("data-tp-action") === "toggle") t.toggle();
    else if (typeof t.stepPitch === "function") t.stepPitch(Number(btn.getAttribute("data-step")) || 0);
    schedule();
  });

  // Round the dial with the arrow keys (a radio group), Home for C and End for B.
  root.addEventListener("keydown", function (e) {
    var current = e.target.closest ? e.target.closest(".sd-tanpura__note") : null;
    if (!current) return;
    var i = notes.indexOf(current);
    var next = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (i + 1) % 12;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (i + 11) % 12;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = 11;
    if (next === null) return;
    e.preventDefault();
    choose(notes[next].getAttribute("data-note"), true);
  });

  root.addEventListener("change", function (e) {
    var t = engine();
    if (t && e.target.name === "tpFirst") t.setFirstString(e.target.value);
    schedule();
  });

  root.addEventListener("input", function (e) {
    var t = engine();
    if (!t) return;
    if (e.target.id === "tpSpeed") {
      t.setTransitionSpeed(parseInt(e.target.value, 10));
      part("speed").textContent = speedName(parseInt(e.target.value, 10));
    } else if (e.target.id === "tpVolume") {
      t.setVolume(parseFloat(e.target.value));
    }
  });

  window.addEventListener("bp:media", schedule);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render);
  else render();
})();
