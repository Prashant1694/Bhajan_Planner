/**
 * Bhajan Planner - the app's small native helpers (public/js/native-ui.js), on every page.
 *
 * - window.BPSheet.confirm(message | { message, isDestructive }): asks with Sandhya's dialog (window.BPUI.confirm,
 *   public/js/ui/ui.js, on every page that asks); a promise of true or false.
 * - A form with data-confirm="question" asks first; its security token is refreshed before it is sent.
 * - A sheet or another file opened on a phone stays inside the app, with a way back (public/js/ui/sheet-reader.js).
 *
 * Redesign R6.2: the old bottom sheets, the old modals' handling (moving them to <body>, the scroll lock, the drag
 * to dismiss), Quick Lyrics' sizes, the keyboard and pane classes and the table-to-cards enhancer are gone with the
 * old sheets that drew them: no page has any of those parts any more.
 */

(function (window, document) {
  "use strict";

  var BPSheet = {
    confirm: function (messageOrOptions, legacyOptions) {
      if (window.BPUI && typeof window.BPUI.confirm === "function") {
        return window.BPUI.confirm(messageOrOptions, legacyOptions);
      }
      // (Only a page without the UI script: the browser's own question.)
      var message =
        typeof messageOrOptions === "string"
          ? messageOrOptions
          : (messageOrOptions && messageOrOptions.message) || "Are you sure?";
      return Promise.resolve(window.confirm(message));
    },

    // The router calls this when it navigates; no old sheet is ever open now.
    closeAll: function () {}
  };
  window.BPSheet = BPSheet;

  // ── A form that asks first (data-confirm), and its security token ──────────
  function syncFormCsrfBeforeSubmit(form) {
    if (!form || !form.querySelector) return;
    var method = String(form.getAttribute("method") || form.method || "GET").toUpperCase();
    if (["POST", "PUT", "PATCH", "DELETE"].indexOf(method) === -1) return;
    var rawAction = form.getAttribute("action");
    if (rawAction) {
      try {
        if (new URL(rawAction, window.location.origin).origin !== window.location.origin) return;
      } catch (_) {
        return;
      }
    }
    var meta = document.querySelector('meta[name="csrf-token"]');
    var token = (meta && meta.getAttribute("content")) || window.csrfToken || "";
    if (!token) return;
    var input = form.querySelector('input[name="_csrf"]');
    if (!input) {
      input = document.createElement("input");
      input.type = "hidden";
      input.name = "_csrf";
      form.appendChild(input);
    }
    input.value = token;
  }

  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!form || !form.getAttribute) return;
    var confirmMsg = form.getAttribute("data-confirm");
    if (confirmMsg && !form._bpConfirmed) {
      e.preventDefault();
      e.stopImmediatePropagation();
      var isDestructive = /delete|remove|purge|reset|discard|archive/i.test(confirmMsg);
      BPSheet.confirm({
        message: confirmMsg,
        isDestructive: isDestructive
      }).then(function (ok) {
        if (ok) {
          form._bpConfirmed = true;
          syncFormCsrfBeforeSubmit(form);
          form.submit();
        }
      });
    }
  }, true);

  // ── A file opened on a phone stays inside the app ──────────────────────────
  // An app on an iPhone's Home Screen opens a PDF, or any download, over itself and with no Back button: singers had to
  // close the app to leave a bhajan's sheet (reported 2026-12-26; WebKit bug 290847). So on phones and tablets a link
  // to /sheets/ opens in the app's own window. In the app on an iPhone or iPad the other files do too: the plan's PDF
  // in that window, a file to keep (the Calendar button's, a coordinator's Excel export) in the phone's own "save or
  // open" list. A computer opens the sheet in a new tab, and every browser downloads the other files, as before.
  var nav = window.navigator;
  // (An iPad says it is a Mac.)
  var handheld =
    /iPad|iPhone|iPod|Android/i.test(nav.userAgent) ||
    (nav.platform === "MacIntel" && nav.maxTouchPoints > 1) ||
    Boolean(window.matchMedia && window.matchMedia("(hover: none) and (pointer: coarse)").matches);

  function staysInApp(link) {
    if (link.protocol !== window.location.protocol || link.host !== window.location.host) return false;
    if (/^\/sheets\/.+\.pdf$/i.test(link.pathname)) return true;
    var file = link.hasAttribute("download") || /\.(pdf|ics|csv|xlsx?)$|\/export|\/download$/i.test(link.pathname);
    return file && nav.standalone === true; // (Apple's own flag: opened from the Home Screen)
  }

  function fetched(tag, attributes) {
    return new Promise(function (resolve, reject) {
      var el = Object.assign(document.createElement(tag), attributes, { onload: resolve, onerror: reject });
      document.head.appendChild(el);
    });
  }

  // The window and its styles come with the first file opened, not with every page.
  var reader = null;
  document.addEventListener("click", function (e) {
    if (!handheld || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var link = e.target.closest && e.target.closest("a[href]");
    if (!link || !staysInApp(link)) return;
    var name = link.download || decodeURIComponent(link.pathname.split("/").pop());
    var pdf = /\.pdf$/i.test(name);
    if (!pdf && !nav.canShare) return;
    e.preventDefault();
    reader =
      reader ||
      Promise.all([
        fetched("script", { src: "/js/ui/sheet-reader.js?v=1" }),
        fetched("link", { rel: "stylesheet", href: "/css/sandhya/pages/reader.css?v=1" })
      ]);
    reader
      .then(function () {
        window.BPSheetReader[pdf ? "open" : "keep"](link, name);
      })
      .catch(function () {
        reader = null;
        if (window.BPUI && window.BPI18n) window.BPUI.toast(window.BPI18n.t("js.sheet.failed"));
      });
  });
})(window, document);
