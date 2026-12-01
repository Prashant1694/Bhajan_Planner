/**
 * Bhajan Planner - the app's small native helpers (public/js/native-ui.js), on every page.
 *
 * - window.BPSheet.confirm(message | { message, isDestructive }): asks with Sandhya's dialog (window.BPUI.confirm,
 *   public/js/ui/ui.js, on every page that asks); a promise of true or false.
 * - A form with data-confirm="question" asks first; its security token is refreshed before it is sent.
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
})(window, document);
