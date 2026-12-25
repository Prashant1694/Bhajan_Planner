/* Sandhya UI behaviour (redesign R0.4): the few things markup and CSS cannot do alone.
   One delegated listener per event type for the whole document, so content the app shell swaps in works without
   any setup step; call BPUI.init(root) after inserting markup that holds a dial, a PIN pad or the theme switch.
   No inline script anywhere: a page registers its actions with BPUI.on(name, handler).
   - data-action="name" on a control calls the handler registered for that name. Built in: sheet-open
     (data-target="<dialog id>"), sheet-close, toggle-pressed, row-more, toast (data-message).
   - Sheets and dialogs are <dialog class="sd-sheet|sd-dialog">: showModal keeps focus inside and Escape closes;
     a tap on the backdrop or a downward swipe on the grabber closes too; focus goes back to the control that opened it.
   - One toast host for the whole app: BPUI.toast("Saved").
   - Pitch dial: a range input lies over the stops and carries the value and the arrow keys; the stops follow it.
   - Swipe rows: drag a row left for its actions (touch and pen), or use the row's "more" button.
   - PIN pad: digits fill a hidden input; "bp:pin" fires on the pad when every digit is in.
   - The Day / Night / Auto switch, shown only where the server allows it (the development site). */
(function () {
  "use strict";

  // A phrase in the page's language (multilingual module: public/js/ui/i18n.js, loaded before this file).
  function t(key, params) {
    return window.BPI18n ? window.BPI18n.t(key, params) : key;
  }

  var doc = document;
  var handlers = Object.create(null);
  var drag = null; // the sheet or row being dragged
  var openRow = null; // the swipe row showing its actions
  var suppressClick = false; // set when a row swipe ends, so the swipe does not also count as a tap

  function closest(el, selector) {
    return el && el.nodeType === 1 && el.closest ? el.closest(selector) : null;
  }

  function isOverlay(el) {
    return Boolean(el && el.classList && (el.classList.contains("sd-sheet") || el.classList.contains("sd-dialog")));
  }

  /* ---------- Actions ---------- */
  function on(name, handler) {
    handlers[name] = handler;
  }

  // Runs before every other click listener (window, capture phase), the app shell's link handling included.
  window.addEventListener(
    "click",
    function (e) {
      if (!suppressClick) return;
      suppressClick = false;
      e.preventDefault();
      e.stopPropagation();
    },
    true
  );

  doc.addEventListener("click", function (e) {
    var el = closest(e.target, "[data-action]");
    if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") return;
    var handler = handlers[el.getAttribute("data-action")];
    if (handler) handler(el, e);
  });

  /* ---------- Sheets and dialogs ---------- */
  var openers = typeof WeakMap === "function" ? new WeakMap() : null;

  function openSheet(dialog, from) {
    if (!dialog || dialog.open) return;
    if (openers) openers.set(dialog, from || doc.activeElement);
    dialog.style.transform = "";
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }

  function closeSheet(dialog) {
    if (!dialog || !dialog.open) return;
    if (typeof dialog.close === "function") {
      dialog.close();
    } else {
      dialog.removeAttribute("open");
      dialog.dispatchEvent(new Event("close"));
    }
  }

  // "Skip to the page", the first stop for a keyboard (views/app-shell.ejs, views/layouts/main.ejs): focus moves to
  // the page itself, and the address stays as it is (a #hash would add a step to Back).
  on("skip-to-page", function (el, e) {
    var target = doc.getElementById((el.getAttribute("href") || "").replace(/^#/, ""));
    if (!target) return;
    e.preventDefault();
    target.focus();
  });

  on("sheet-open", function (el) {
    openSheet(doc.getElementById(el.getAttribute("data-target") || ""), el);
  });
  on("sheet-close", function (el) {
    closeSheet(closest(el, "dialog"));
  });

  // "close" does not bubble: listen in the capture phase to see every dialog's.
  doc.addEventListener(
    "close",
    function (e) {
      var dialog = e.target;
      if (!isOverlay(dialog)) return;
      dialog.style.transform = "";
      dialog.style.transition = "";
      var back = openers && openers.get(dialog);
      if (openers) openers.delete(dialog);
      if (back && back.isConnected && typeof back.focus === "function") back.focus();
    },
    true
  );

  // A tap on the backdrop lands on the dialog element itself, outside its box.
  doc.addEventListener("click", function (e) {
    var dialog = e.target;
    if (!isOverlay(dialog) || !dialog.open || e.detail === 0) return;
    var r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeSheet(dialog);
  });

  /* ---------- Toasts ---------- */
  function toastHost() {
    // Over an open modal the page behind is inert, so the toast goes inside the top dialog.
    var dialogs = doc.querySelectorAll("dialog[open]");
    var scope = dialogs.length ? dialogs[dialogs.length - 1] : doc.body;
    var host = scope.querySelector(".sd-toasts");
    if (!host || (scope === doc.body && closest(host, "dialog"))) {
      host = doc.createElement("div");
      host.className = "sd-toasts";
      host.setAttribute("role", "status");
      host.setAttribute("aria-live", "polite");
      scope.appendChild(host);
    }
    return host;
  }

  // options.action: { label, onClick } adds a button (the router's "Retry"); options.timeout in ms.
  function toast(message, options) {
    var opts = options || {};
    var el = doc.createElement("div");
    el.className = "sd-toast";
    var text = doc.createElement("span");
    text.textContent = String(message);
    el.appendChild(text);
    var remove = function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    };
    if (opts.action && typeof opts.action.onClick === "function") {
      var btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "sd-toast__action";
      btn.textContent = opts.action.label || t("common.retry");
      btn.addEventListener("click", function () {
        remove();
        opts.action.onClick();
      });
      el.appendChild(btn);
    }
    toastHost().appendChild(el);
    setTimeout(remove, opts.timeout || (opts.action ? 8000 : 3500));
    return el;
  }

  on("toast", function (el) {
    toast(el.getAttribute("data-message") || "");
  });

  /* ---------- Confirm (a dialog that answers yes or no) ---------- */
  // BPUI.confirm("Remove this?", { isDestructive: true }) or BPUI.confirm({ title, message, confirmText, cancelText,
  // isDestructive }): a Promise of true (confirmed) or false (cancelled, Escape, a tap outside). A destructive question
  // starts with the safe answer focused. Today's BPSheet.confirm (native-ui.js) hands its questions here.
  function confirmDialog(messageOrOptions, maybeOptions) {
    var opts = typeof messageOrOptions === "string" ? Object.assign({ message: messageOrOptions }, maybeOptions || {}) : messageOrOptions || {};
    var destructive = Boolean(opts.isDestructive);
    return new Promise(function (resolve) {
      var dialog = doc.createElement("dialog");
      dialog.className = "sd-dialog sd-chrome";
      dialog.setAttribute("role", "alertdialog");
      var id = "sdConfirm" + Date.now();
      dialog.setAttribute("aria-labelledby", id + "T");
      dialog.setAttribute("aria-describedby", id + "M");
      var title = doc.createElement("h2");
      title.className = "sd-heading";
      title.id = id + "T";
      title.textContent = opts.title || (destructive ? t("common.confirm.sureTitle") : t("common.confirm.title"));
      var message = doc.createElement("p");
      message.className = "sd-sheet-text";
      message.id = id + "M";
      message.textContent = opts.message || t("common.confirm.message");
      var row = doc.createElement("div");
      row.className = "sd-dialog__actions";
      var cancel = doc.createElement("button");
      cancel.type = "button";
      cancel.className = "sd-btn";
      cancel.textContent = opts.cancelText || t("common.cancel");
      var ok = doc.createElement("button");
      ok.type = "button";
      ok.className = "sd-btn " + (destructive ? "sd-btn--danger" : "sd-btn--primary");
      ok.textContent = opts.confirmText || (destructive ? t("common.confirm.yes") : t("common.confirm.ok"));
      row.appendChild(cancel);
      row.appendChild(ok);
      dialog.appendChild(title);
      dialog.appendChild(message);
      dialog.appendChild(row);
      var answer = false;
      cancel.addEventListener("click", function () {
        closeSheet(dialog);
      });
      ok.addEventListener("click", function () {
        answer = true;
        closeSheet(dialog);
      });
      dialog.addEventListener("close", function () {
        if (dialog.parentNode) dialog.parentNode.removeChild(dialog);
        resolve(answer);
      });
      doc.body.appendChild(dialog);
      openSheet(dialog);
      (destructive ? cancel : ok).focus();
    });
  }

  /* ---------- Pressed chips ---------- */
  on("toggle-pressed", function (el) {
    el.setAttribute("aria-pressed", el.getAttribute("aria-pressed") === "true" ? "false" : "true");
  });

  /* ---------- Pitch dial ---------- */
  function syncDial(dial) {
    var range = dial.querySelector(".sd-dial__range");
    if (!range) return;
    var index = Number(range.value);
    var stops = dial.querySelectorAll(".sd-dial__stop");
    for (var i = 0; i < stops.length; i++) {
      var selected = i === index;
      stops[i].classList.toggle("is-selected", selected);
      if (selected) {
        var text = stops[i].getAttribute("data-text");
        if (text) range.setAttribute("aria-valuetext", text);
        var field = dial.querySelector("[data-dial-value]");
        if (field) field.value = stops[i].getAttribute("data-value") || "";
      }
    }
  }

  doc.addEventListener("input", function (e) {
    var dial = closest(e.target, "[data-dial]");
    if (dial && e.target.classList.contains("sd-dial__range")) syncDial(dial);
  });

  /* ---------- Swipe rows ---------- */
  function rowParts(row) {
    return {
      main: row.querySelector(".sd-row__main"),
      actions: row.querySelector(".sd-row__actions"),
      more: row.querySelector('[data-action="row-more"]')
    };
  }

  function setRow(row, open) {
    var parts = rowParts(row);
    if (!parts.main || !parts.actions) return;
    parts.main.style.transform = "";
    row.classList.remove("is-dragging");
    if (open) {
      if (openRow && openRow !== row) setRow(openRow, false);
      parts.actions.hidden = false;
      row.style.setProperty("--sd-swipe-width", -parts.actions.offsetWidth + "px");
      row.classList.add("is-open");
      openRow = row;
    } else {
      row.classList.remove("is-open");
      if (openRow === row) openRow = null;
      setTimeout(function () {
        if (!row.classList.contains("is-open") && !row.classList.contains("is-dragging")) parts.actions.hidden = true;
      }, 240);
    }
    if (parts.more) parts.more.setAttribute("aria-expanded", open ? "true" : "false");
  }

  on("row-more", function (el) {
    var row = closest(el, ".sd-row");
    if (!row) return;
    var open = !row.classList.contains("is-open");
    setRow(row, open);
    if (open) {
      var first = row.querySelector(".sd-row__actions button, .sd-row__actions a");
      if (first) first.focus();
    }
  });

  doc.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && openRow && openRow.contains(doc.activeElement)) {
      var more = rowParts(openRow).more;
      setRow(openRow, false);
      if (more) more.focus();
    }
  });

  /* ---------- Dragging: sheets (grabber) and rows ---------- */
  doc.addEventListener("pointerdown", function (e) {
    suppressClick = false;
    if (openRow && !openRow.contains(e.target)) setRow(openRow, false);

    var grab = closest(e.target, ".sd-sheet__grab");
    var sheet = grab && closest(grab, ".sd-sheet, .sd-detail");
    if (sheet) {
      drag = { kind: "sheet", el: sheet, y: e.clientY, t: e.timeStamp, dy: 0 };
      sheet.classList.add("is-dragging");
      if (grab.setPointerCapture) grab.setPointerCapture(e.pointerId);
      return;
    }

    var main = closest(e.target, ".sd-row__main");
    var row = main && closest(main, ".sd-row");
    if (row && e.pointerType !== "mouse" && row.querySelector(".sd-row__actions")) {
      drag = { kind: "row", el: row, main: main, x: e.clientX, y: e.clientY, started: false, open: row.classList.contains("is-open") };
    }
  });

  doc.addEventListener("pointermove", function (e) {
    if (!drag) return;
    if (drag.kind === "sheet") {
      drag.dy = Math.max(0, e.clientY - drag.y);
      drag.el.style.transform = "translateY(" + drag.dy + "px)";
      return;
    }
    var dx = e.clientX - drag.x;
    var dy = e.clientY - drag.y;
    if (!drag.started) {
      if (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx)) {
        drag = null; // a scroll, not a swipe
        return;
      }
      if (Math.abs(dx) < 8) return;
      var actions = rowParts(drag.el).actions;
      actions.hidden = false;
      drag.width = actions.offsetWidth;
      drag.started = true;
      drag.el.classList.add("is-dragging");
    }
    var base = drag.open ? -drag.width : 0;
    var x = Math.min(0, Math.max(-drag.width * 1.15, base + dx));
    drag.x2 = x;
    drag.main.style.transform = "translateX(" + x + "px)";
  });

  function endDrag(e) {
    if (!drag) return;
    var d = drag;
    drag = null;
    if (d.kind === "sheet") {
      d.el.classList.remove("is-dragging");
      var quick = d.dy > 40 && e.timeStamp - d.t < 250;
      if (d.dy > 110 || quick) {
        d.el.style.transition = "transform var(--sd-dur-2) var(--sd-ease)";
        d.el.style.transform = "translateY(100%)";
        setTimeout(function () {
          // A sheet that is not a <dialog> (the app shell's detail sheet) closes through its owner, which keeps the
          // browser history right: data-close-action names the handler.
          var action = d.el.getAttribute("data-close-action");
          if (action && handlers[action]) handlers[action](d.el);
          else closeSheet(d.el);
          // The owner may close it a moment later (after a history step): it stays down until then.
          var frames = 0;
          var release = function () {
            var open = d.el.tagName === "DIALOG" ? d.el.open : d.el.classList.contains("open");
            if (open && ++frames < 60) return requestAnimationFrame(release);
            d.el.style.transition = "";
            d.el.style.transform = "";
          };
          release();
        }, 200);
      } else {
        d.el.style.transform = "";
      }
      return;
    }
    if (!d.started) return;
    // Browsers seldom send a click after a drag; when one comes, it is swallowed (cleared by the next touch).
    suppressClick = true;
    setTimeout(function () {
      suppressClick = false;
    }, 400);
    setRow(d.el, typeof d.x2 === "number" && d.x2 < -d.width / 2);
  }

  doc.addEventListener("pointerup", endDrag);
  doc.addEventListener("pointercancel", endDrag);

  /* ---------- PIN pad ---------- */
  function pinValue(box) {
    var field = box.querySelector("[data-pin-value]");
    return field ? field.value : "";
  }

  function setPin(box, value) {
    var length = Number(box.getAttribute("data-length")) || 4;
    value = String(value).replace(/\D/g, "").slice(0, length);
    var field = box.querySelector("[data-pin-value]");
    if (field) field.value = value;
    var dots = box.querySelectorAll(".sd-pin__dot");
    for (var i = 0; i < dots.length; i++) dots[i].classList.toggle("is-filled", i < value.length);
    var status = box.querySelector("[data-pin-status]");
    if (status) status.textContent = t("common.pin.status", { count: value.length, length: length });
    if (value.length === length) {
      box.dispatchEvent(new CustomEvent("bp:pin", { bubbles: true, detail: { pin: value } }));
    }
  }

  doc.addEventListener("click", function (e) {
    var key = closest(e.target, "[data-digit], [data-pin-back]");
    var box = key && closest(key, "[data-pin]");
    if (!box) return;
    if (key.hasAttribute("data-pin-back")) setPin(box, pinValue(box).slice(0, -1));
    else setPin(box, pinValue(box) + key.getAttribute("data-digit"));
  });

  doc.addEventListener("keydown", function (e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var box = closest(e.target, "[data-pin]");
    if (!box && e.target === doc.body) {
      var boxes = doc.querySelectorAll("[data-pin]");
      if (boxes.length === 1) box = boxes[0];
    }
    if (!box) return;
    if (/^[0-9]$/.test(e.key)) {
      e.preventDefault();
      setPin(box, pinValue(box) + e.key);
    } else if (e.key === "Backspace") {
      e.preventDefault();
      setPin(box, pinValue(box).slice(0, -1));
    }
  });

  /* ---------- Day / Night / Auto switch (testing only) ---------- */
  var SWITCH = "[data-theme-switch]:not(html)"; // <html> has the mark too
  doc.addEventListener("change", function (e) {
    var box = closest(e.target, SWITCH);
    if (box && e.target.type === "radio" && window.BPTheme) window.BPTheme.set(e.target.value);
    // Larger text (release plan S7c): kept on this phone by theme-init.js, applied at once.
    var size = closest(e.target, "[data-text-switch]");
    if (size && e.target.type === "radio" && window.BPTheme && window.BPTheme.setTextSize) window.BPTheme.setTextSize(e.target.value);
  });

  function initTextSwitch(box) {
    var api = window.BPTheme;
    var radio = api && api.textSize ? box.querySelector('input[value="' + api.textSize() + '"]') : null;
    if (radio) radio.checked = true;
  }

  function initThemeSwitch(box) {
    var api = window.BPTheme;
    if (!api || !api.switchOn) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    var radio = box.querySelector('input[value="' + api.current().mode + '"]');
    if (radio) radio.checked = true;
  }

  /* ---------- Set up markup (on load, and after the shell inserts a page) ---------- */
  function init(root) {
    var scope = root || doc;
    var i;
    var dials = scope.querySelectorAll("[data-dial]");
    for (i = 0; i < dials.length; i++) syncDial(dials[i]);
    var pins = scope.querySelectorAll("[data-pin]");
    for (i = 0; i < pins.length; i++) setPin(pins[i], pinValue(pins[i]));
    var switches = scope.querySelectorAll(SWITCH);
    for (i = 0; i < switches.length; i++) initThemeSwitch(switches[i]);
    var sizes = scope.querySelectorAll("[data-text-switch]");
    for (i = 0; i < sizes.length; i++) initTextSwitch(sizes[i]);
  }

  window.BPUI = {
    on: on,
    init: init,
    toast: toast,
    confirm: confirmDialog,
    openSheet: openSheet,
    closeSheet: closeSheet,
    setRow: setRow
  };

  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", function () { init(doc); });
  else init(doc);
})();
