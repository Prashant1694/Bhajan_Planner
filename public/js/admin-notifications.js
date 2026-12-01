/* Notifications for the admins (redesign R4.3): the behaviour of views/admin-notifications.ejs, the old page's logic
   with no inline handler.
   - "Send a notification" opens its sheet: to everyone (super admins) or one singer, sent to
     /admin/notifications/send-custom.
   - "Send a test to this device": to this browser only, proved by its device id and push address
     (/api/notifications/test-device; audit P2.12, P3.8).
   - A sent notification can be deleted (/admin/notifications/:id/delete).
   Messages are the app's toasts; questions its confirm sheet (public/js/ui/ui.js). */
(function () {
  "use strict";

  const root = document.querySelector("[data-notify-root]");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  const $ = (id) => document.getElementById(id);
  const ui = () => window.BPUI || null;
  function say(text) {
    const u = ui();
    if (u && u.toast) u.toast(text);
    else window.alert(text);
  }
  async function ask(message) {
    const u = ui();
    if (u && u.confirm) return u.confirm({ message, isDestructive: true });
    return window.confirm(message);
  }
  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }
  function post(url, body) {
    return fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }
  function showError(text) {
    const el = $("custFormMsg");
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  function audience() {
    const picked = root.querySelector('input[name="custTarget"]:checked');
    return picked ? picked.value : "singer";
  }
  function syncAudience() {
    const one = audience() === "singer";
    $("singerSelectWrap").hidden = !one;
    $("custSingerId").required = one;
  }

  async function sendCustom(e) {
    e.preventDefault();
    showError("");
    const target = audience();
    const singerId = $("custSingerId").value;
    if (target === "singer" && !singerId) {
      showError("Choose the singer.");
      return;
    }
    const button = $("custSubmitBtn");
    button.disabled = true;
    button.textContent = "Sending…";
    try {
      const res = await post("/admin/notifications/send-custom", {
        title: $("custTitle").value.trim(),
        body: $("custBody").value.trim(),
        link: $("custLink").value.trim() || "/",
        target_type: target,
        singer_id: singerId || null
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || "");
      window.location.reload();
    } catch (err) {
      showError((err && err.message) || "The notification did not go. Try again.");
      button.disabled = false;
      button.textContent = "Send it now";
    }
  }

  // This browser's push address, if it has one: with the device id it proves the test goes to this device.
  async function pushEndpoint() {
    try {
      if (!("serviceWorker" in navigator)) return "";
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
      return sub && sub.endpoint ? sub.endpoint : "";
    } catch (_) {
      return "";
    }
  }

  async function sendTest(button) {
    button.disabled = true;
    try {
      const res = await post("/api/notifications/test-device", { device_id: window.BP_DEVICE_ID || "", endpoint: await pushEndpoint() });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) say("A test went to this device: look at its notifications.");
      else say((data.error || "The test could not be sent.") + (res.status === 403 ? " Turn notifications on for this device in Reminders first." : ""));
    } catch (_) {
      say("No connection. Try again.");
    } finally {
      button.disabled = false;
    }
  }

  async function remove(button) {
    const id = Number(button.getAttribute("data-id")) || 0;
    if (!id || !(await ask("Delete this notification? Singers no longer see it in the app."))) return;
    button.disabled = true;
    try {
      const res = await post(`/admin/notifications/${id}/delete`);
      if (!res.ok) throw new Error("");
      window.location.reload();
    } catch (_) {
      say("The notification could not be deleted. Try again.");
      button.disabled = false;
    }
  }

  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest("[data-action]") : null;
    if (!el || !root.contains(el) || el.disabled) return;
    switch (el.getAttribute("data-action")) {
      case "notify-new": {
        const u = ui();
        const sheet = $("customNotifSheet");
        if (u && u.openSheet) u.openSheet(sheet, el);
        else if (sheet && sheet.showModal) sheet.showModal();
        syncAudience();
        break;
      }
      case "notify-test":
        sendTest(el);
        break;
      case "notify-delete":
        remove(el);
        break;
      default:
        break;
    }
  });
  root.addEventListener("change", (e) => {
    if (e.target.name === "custTarget") syncAudience();
  });
  const form = $("customNotifForm");
  if (form) form.addEventListener("submit", sendCustom);
})();
