/* The studio's finishing row (redesign R7.6, the user's "go ahead", 2026-12-01): Verify, Mix, Render, Preview, Upload
   in one row in the DAW's master dock, naming the session and the file that is armed for upload. It is a guide only:
   it reads the existing controls to show which step is done and which is next, and a tap on a step takes you to that
   step's own control (switching tab where needed) and points at it. It never presses one: the final mix still goes
   up only on the Upload button, after a preview, and nothing here touches the stems or the upload. */
(function () {
  "use strict";

  var row = document.getElementById("lsFinishRow");
  if (!row) return;
  var $ = function (id) {
    return document.getElementById(id);
  };
  var shown = function (el) {
    return Boolean(el) && el.style.display !== "none" && !el.classList.contains("ls-is-hidden") && el.getClientRects().length > 0;
  };
  var previewHeard = false;
  var published = false;

  // Where each step's own control is; the Upload button lives in the console's R2 panel.
  var TARGETS = {
    verify: function () {
      return $("lsDawAnalyzeMixBtn");
    },
    mix: function () {
      return $("lsDawLufsSelect");
    },
    render: function () {
      return $("lsDawRenderBtn");
    },
    preview: function () {
      var audio = $("lsDawRenderPreviewAudio");
      return shown(audio) ? audio : $("lsDawRenderBtn");
    },
    upload: function () {
      return $("lsPublishR2Btn");
    }
  };

  function state() {
    var analyze = $("lsDawAnalyzeMixBtn");
    var render = $("lsDawRenderBtn");
    var audio = $("lsDawRenderPreviewAudio");
    var upload = $("lsPublishR2Btn");
    var measured = shown($("lsDawLoudnessReport")) || shown($("lsDawLoudnessReportCard"));
    var rendered = shown($("lsDawDownloadRenderedBtn")) || Boolean(audio && audio.getAttribute("src"));
    return {
      verify: measured ? "done" : analyze && !analyze.disabled ? "ready" : "waiting",
      mix: rendered ? "done" : render && !render.disabled ? "ready" : "waiting",
      render: rendered ? "done" : render && !render.disabled ? "ready" : "waiting",
      preview: previewHeard && rendered ? "done" : rendered ? "ready" : "waiting",
      upload: published ? "done" : upload && !upload.disabled ? "ready" : "waiting"
    };
  }

  var WORDS = { done: "done", ready: "ready", waiting: "not yet" };

  function update() {
    var s = state();
    var next = null;
    row.querySelectorAll("[data-finish-step]").forEach(function (btn) {
      var step = btn.getAttribute("data-finish-step");
      var st = s[step];
      btn.classList.toggle("is-done", st === "done");
      btn.classList.toggle("is-ready", st === "ready");
      if (!next && st !== "done") next = btn;
      var word = btn.querySelector("[data-finish-state]");
      if (word) word.textContent = WORDS[st];
    });
    row.querySelectorAll("[data-finish-step]").forEach(function (btn) {
      if (btn === next) btn.setAttribute("aria-current", "step");
      else btn.removeAttribute("aria-current");
    });
    // The session, and the file armed for upload (its key in the R2 panel).
    var date = ($("lsSessionDateInput") && $("lsSessionDateInput").value) || "";
    var key = ($("lsR2KeyInput") && $("lsR2KeyInput").value) || "";
    var armed = $("lsFinishArmed");
    if (armed) {
      armed.textContent = key
        ? "Armed: " + key.split("/").pop() + (date ? " for " + date : "")
        : "Nothing armed yet" + (date ? " for " + date : "") + ": render the final mix first";
    }
  }

  function pointAt(el) {
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("ls-finish-pointed");
    void el.offsetWidth;
    el.classList.add("ls-finish-pointed");
    window.setTimeout(function () {
      el.classList.remove("ls-finish-pointed");
    }, 1800);
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
  }

  row.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-finish-step]");
    if (!btn) return;
    var step = btn.getAttribute("data-finish-step");
    if (step === "upload") {
      // The console's R2 panel: its tab and its sub-tab are switched like a tap on them would; Upload is not pressed.
      var live = $("lsTabLiveBtn");
      if (live && !live.classList.contains("is-active")) live.click();
      var r2 = document.querySelector('[data-rec-tab-btn="r2"]');
      if (r2 && !r2.classList.contains("is-active")) r2.click();
    }
    window.setTimeout(function () {
      pointAt(TARGETS[step]());
    }, 60);
  });

  var audio = $("lsDawRenderPreviewAudio");
  if (audio) {
    audio.addEventListener("play", function () {
      previewHeard = true;
      update();
    });
    // A new render is a new file to hear.
    new MutationObserver(function () {
      previewHeard = false;
      published = false;
      update();
    }).observe(audio, { attributes: true, attributeFilter: ["src"] });
  }
  window.addEventListener("ls:final-mix-published", function () {
    published = true;
    update();
  });

  update();
  window.setInterval(update, 1000);
})();
