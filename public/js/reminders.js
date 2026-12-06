/* Reminders (redesign R2.7): the behaviour of views/notification-settings.ejs, the old page's logic in plain words.
   - This phone's state (/api/notifications/subscription-status): reminders on or off, and whether they show on the
     lock screen (Web Push, public/js/notifications.js BPPush), with a test.
   - Turning them on: the name and its PIN (a sign-in), then the subscription; another name the same way; off ends
     this phone's subscription and remembers the opt-out (audit P6.7).
   - Whether a name has a PIN is not public (audit P2.6): this always asks for the PIN.
   - A singer signed in turns them on in one tap, with no name to pick or PIN (release plan S7c). Someone who is not
     a singer gets the announcements only, with no name (S7a: the browser's push is needed for that).
   - Which pushes this phone gets: a switch per kind (S7a, /api/notifications/kinds); the bell lists everything.
   - The taps you can feel: vibration and the soft click (public/js/haptics.js BPHaptics), with a try for each.
   window.BPReminders.init(root) runs when the page is set up (script.js's initPageEnhancements). */
(function () {
  "use strict";

  if (window.BPReminders) return;

  const SIGN_IN = "/singer/login?redirect=%2Fnotification-settings";
  // Words: the page's language (window.BPI18n, js.rem.*); a message the server sends is shown as it comes.
  const t = (key, params) => (window.BPI18n ? window.BPI18n.t(key, params) : key);

  function deviceId() {
    if (window.BP_DEVICE_ID) return window.BP_DEVICE_ID;
    try {
      let id = localStorage.getItem("bp_device_id");
      if (!id) {
        id = "dev_" + Date.now().toString(36) + "_" + Math.random().toString(36).substring(2, 9);
        localStorage.setItem("bp_device_id", id);
        // As public/js/notifications.js: a new device counts the past week's notifications as unread.
        localStorage.setItem("bp_device_since", new Date(Date.now() - 7 * 86400000).toISOString());
      }
      return id;
    } catch (_) {
      return "";
    }
  }

  function csrfToken() {
    if (window.csrfToken) return window.csrfToken;
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute("content") || "" : "";
  }

  function postJson(url, body) {
    return fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
      body: JSON.stringify(body || {})
    }).then((res) =>
      res
        .json()
        .catch(() => ({}))
        .then((data) => ({ ok: res.ok, status: res.status, data }))
    );
  }

  // This browser's push address: it shows the server that a test or "off" comes from this very browser, not from
  // someone who only knows the device id (audit P2.12).
  async function currentPushEndpoint() {
    try {
      if (!("serviceWorker" in navigator)) return "";
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
      return sub && sub.endpoint ? sub.endpoint : "";
    } catch (_) {
      return "";
    }
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const raw = window.atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; ++i) out[i] = raw.charCodeAt(i);
    return out;
  }

  function show(el, text) {
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  function init(scope) {
    const root =
      scope && scope.nodeType === 1 && scope.matches("[data-reminders-root]")
        ? scope
        : scope && scope.querySelector
          ? scope.querySelector("[data-reminders-root]")
          : null;
    if (!root || root.getAttribute("data-ready") === "1") return;
    root.setAttribute("data-ready", "1");
    const $ = (id) => root.querySelector("#" + id);
    const device = deviceId();

    const singerSelect = $("singerSelect");
    const changeSelect = $("singerChangeSelect");
    const enableBtn = $("notifEnableBtn");
    const changeBtn = $("notifChangeBtn");
    const disableBtn = $("notifDisableBtn");
    const statusText = $("notifStatusText");
    const nativeBox = $("nativePushStatusBox");
    const enableNativeBtn = $("notifEnableNativeBtn");
    const testNativeBtn = $("notifTestNativeBtn");
    const actionMsg = $("nativePushActionMsg");
    const manageTitle = $("notifManageTitle").textContent;

    function message(text, isError) {
      show(actionMsg, text);
      if (actionMsg) actionMsg.classList.toggle("is-error", Boolean(isError));
    }

    // ------------------------------------------------------------ the lock screen (Web Push)
    function renderPush(data) {
      const support =
        window.BPPush && typeof window.BPPush.getSupportInfo === "function"
          ? window.BPPush.getSupportInfo()
          : {
              supported: "Notification" in window && "serviceWorker" in navigator && "PushManager" in window,
              isSecureContext: window.isSecureContext,
              needsIosInstall: false,
              permission: "Notification" in window ? Notification.permission : "unsupported"
            };
      enableNativeBtn.hidden = true;
      testNativeBtn.hidden = true;
      nativeBox.classList.remove("is-on");
      let note;
      if (!data.vapidConfigured) note = t("js.rem.noServer");
      else if (support.needsIosInstall) note = t("js.rem.iphone");
      else if (!support.isSecureContext) note = t("js.rem.https");
      else if (!support.supported) note = t("js.rem.browser");
      else if (support.permission === "denied") note = t("js.rem.blocked");
      else if (data.hasNativePush && support.permission === "granted") {
        note = t("js.rem.onLock");
        nativeBox.classList.add("is-on");
        testNativeBtn.hidden = false;
      } else {
        note = data.subscribed ? t("js.rem.appOnly") : t("js.rem.chooseBelow");
        if (data.subscribed || data.hasSessionSinger) enableNativeBtn.hidden = false;
      }
      show(nativeBox, note);
    }

    // ------------------------------------------------------------ which pushes this phone gets (S7a)
    const kindsSection = $("notifKindsSection");
    const kindsMsg = $("notifKindsMsg");

    function renderKinds(data) {
      kindsSection.hidden = !data.subscribed;
      const allowed = Array.isArray(data.kinds) ? data.kinds : [];
      const muted = Array.isArray(data.muted) ? data.muted : [];
      root.querySelectorAll("[data-kind-row]").forEach((row) => {
        const kind = row.getAttribute("data-kind-row");
        row.hidden = !allowed.includes(kind);
        row.querySelector("input").checked = !muted.includes(kind);
      });
    }

    kindsSection.addEventListener("change", async (e) => {
      const input = e.target.closest("input[data-kind]");
      if (!input) return;
      const muted = Array.from(root.querySelectorAll("[data-kind-row]"))
        .filter((row) => !row.hidden && !row.querySelector("input").checked)
        .map((row) => row.getAttribute("data-kind-row"));
      input.disabled = true;
      show(kindsMsg, "");
      kindsMsg.classList.remove("is-error");
      let saved = false;
      let error = "";
      try {
        const res = await postJson("/api/notifications/kinds", { device_id: device, endpoint: await currentPushEndpoint(), muted });
        saved = res.ok && res.data.success;
        error = (res.data && res.data.error) || "";
      } catch (_) {
        error = t("js.reports.noConnection");
      }
      input.disabled = false;
      if (!saved) {
        input.checked = !input.checked;
        show(kindsMsg, error || t("js.rem.kindsFailed"));
        kindsMsg.classList.add("is-error");
      } else {
        show(kindsMsg, t("js.rem.kindsSaved"));
      }
    });

    function checkStatus() {
      fetch("/api/notifications/subscription-status?device_id=" + encodeURIComponent(device), { credentials: "same-origin" })
        .then((r) => r.json())
        .then((data) => {
          if (!root.isConnected) return;
          const on = Boolean(data.subscribed);
          const signedIn = Boolean(data.hasSessionSinger && data.session_singer_name);
          root.classList.toggle("is-on", on);
          statusText.textContent = !on ? t("js.rem.off") : data.listener ? t("js.rem.onListener") : t("js.rem.onFor", { name: data.singer_name });
          // Signed in: one tap for them; otherwise the name and its PIN, or the announcements only.
          $("notifQuickSection").hidden = on || !signedIn;
          if (!on && signedIn) $("notifQuickText").textContent = t("js.rem.quickFor", { name: data.session_singer_name });
          $("notifEnableSection").hidden = on || signedIn;
          $("notifListenerSection").hidden = on || signedIn;
          $("notifManageSection").hidden = !on;
          $("notifManageTitle").textContent = data.listener ? t("js.rem.asSinger") : manageTitle;
          if (on) changeSelect.value = data.listener ? "" : String(data.singer_id || "");
          renderKinds(data);
          renderPush(data);
        })
        .catch(() => {
          statusText.textContent = t("js.rem.stateFailed");
        });
    }

    // ------------------------------------------------------------ the names
    fetch("/api/singers", { credentials: "same-origin" })
      .then((r) => r.json())
      .then((singers) => {
        const list = (Array.isArray(singers) ? singers : singers.singers || []).slice();
        list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
        list.forEach((s) => {
          singerSelect.add(new Option(s.name, s.id));
          changeSelect.add(new Option(s.name, s.id));
        });
        checkStatus();
      })
      .catch(() => checkStatus());

    function nameChosen(select, section, input, error, button) {
      show(error, "");
      input.value = "";
      section.hidden = !select.value;
      button.disabled = true;
      if (select.value) input.focus();
    }

    function pinTyped(select, input, error, button) {
      input.value = input.value.replace(/\D/g, "").slice(0, 4);
      show(error, "");
      button.disabled = !select.value || input.value.length !== 4;
    }

    function pinError(errorEl, data) {
      if (data && data.needsSetupCode) {
        // The phrase with its link (escaped by the translator; the link is this page's own address).
        errorEl.innerHTML = window.BPI18n ? window.BPI18n.rich("js.rem.noPin", {}, { signin: SIGN_IN }) : "";
        errorEl.hidden = false;
      } else {
        show(errorEl, (data && data.error) || t("js.rem.pinWrong"));
      }
    }

    // The browser's push subscription, asked for inside the tap (the permission prompt needs it): { subscription,
    // pushNote }, the subscription null when the phone cannot or will not (pushNote then says why).
    async function browserSubscription() {
      let subscription = null;
      let pushNote = null;
      if (window.BPPush && typeof window.BPPush.subscribeDevice === "function") {
        const out = await window.BPPush.subscribeDevice({ requestPermission: true });
        if (out && out.ok && out.subscription) subscription = out.subscription;
        else if (out && out.message && out.reason !== "vapid_missing") pushNote = out.message;
      } else if ("Notification" in window && "serviceWorker" in navigator && "PushManager" in window) {
        try {
          if ((await Notification.requestPermission()) === "granted") {
            const { publicKey } = await (await fetch("/api/notifications/vapid-key")).json();
            if (publicKey) {
              const reg = await navigator.serviceWorker.ready;
              subscription = (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) })).toJSON();
            }
          }
        } catch (err) {
          console.warn("Web Push setup note:", err);
        }
      }
      return { subscription, pushNote };
    }

    // The permission is asked inside the tap, then the name and PIN are checked (a sign-in), then this phone is
    // subscribed for that name. With no name (singerId null): for the singer signed in, or, with `listener`, for
    // the announcements only.
    async function subscribe(singerId, pin, errorEl, { listener = false } = {}) {
      try {
        const { subscription, pushNote } = await browserSubscription();
        if (listener && !subscription) {
          show(errorEl, pushNote || t("js.rem.listenerNeedsAllow"));
          return false;
        }

        if (singerId) {
          const login = await postJson("/api/singer/login", { singer_id: parseInt(singerId, 10), pin });
          if (!login.ok || !login.data.success) {
            pinError(errorEl, login.data);
            return false;
          }
          if (login.data.singer && window.AppShell && typeof window.AppShell.onAuthChange === "function") window.AppShell.onAuthChange(login.data.singer);
        }

        let previous = "";
        try {
          previous = localStorage.getItem("bp_last_push_endpoint") || "";
        } catch (_) {}
        const body = { device_id: device, subscription, previous_endpoint: previous };
        if (listener) body.listener = true;
        const res = await postJson("/api/notifications/subscribe", body);
        if (res.ok && res.data.success) {
          if (subscription && subscription.endpoint) {
            try {
              localStorage.setItem("bp_last_push_endpoint", subscription.endpoint);
            } catch (_) {}
          }
          if (pushNote && !res.data.hasNativePush) message(pushNote, true);
          else if (res.data.hasNativePush) message(t("js.rem.onLockToo"));
          return true;
        }
        show(errorEl, res.data.error || t("js.rem.onFailed"));
        return false;
      } catch (err) {
        console.error("Subscription error:", err);
        show(errorEl, t("js.reports.noConnection"));
        return false;
      }
    }

    singerSelect.addEventListener("change", () => nameChosen(singerSelect, $("settingsPinSection"), $("settingsPinInput"), $("settingsPinError"), enableBtn));
    changeSelect.addEventListener("change", () => nameChosen(changeSelect, $("settingsChangePinSection"), $("settingsChangePinInput"), $("settingsChangePinError"), changeBtn));
    $("settingsPinInput").addEventListener("input", () => pinTyped(singerSelect, $("settingsPinInput"), $("settingsPinError"), enableBtn));
    $("settingsChangePinInput").addEventListener("input", () => pinTyped(changeSelect, $("settingsChangePinInput"), $("settingsChangePinError"), changeBtn));

    enableBtn.addEventListener("click", async () => {
      if (!singerSelect.value || $("settingsPinInput").value.length !== 4) return;
      enableBtn.disabled = true;
      enableBtn.textContent = t("js.rem.checkingPin");
      const ok = await subscribe(singerSelect.value, $("settingsPinInput").value, $("settingsPinError"));
      enableBtn.textContent = t("js.rem.enable");
      enableBtn.disabled = false;
      if (ok) checkStatus();
    });

    // One tap for the singer signed in (S7c), and the announcements only for someone who is not a singer (S7a).
    function oneTap(button, errorEl, options) {
      button.addEventListener("click", async () => {
        button.disabled = true;
        show(errorEl, "");
        const ok = await subscribe(null, null, errorEl, options);
        button.disabled = false;
        if (ok) checkStatus();
      });
    }
    oneTap($("notifQuickBtn"), $("notifQuickError"), {});
    oneTap($("notifListenerBtn"), $("notifListenerError"), { listener: true });

    changeBtn.addEventListener("click", async () => {
      if (!changeSelect.value || $("settingsChangePinInput").value.length !== 4) return;
      changeBtn.disabled = true;
      changeBtn.textContent = t("js.rem.checkingPin");
      const ok = await subscribe(changeSelect.value, $("settingsChangePinInput").value, $("settingsChangePinError"));
      changeBtn.textContent = t("js.rem.change");
      changeBtn.disabled = false;
      if (ok) checkStatus();
    });

    disableBtn.addEventListener("click", async () => {
      const ok =
        window.BPUI && typeof window.BPUI.confirm === "function"
          ? await window.BPUI.confirm({ title: t("js.rem.offAsk"), message: t("js.rem.offAgain"), confirmText: t("js.rem.turnOff"), isDestructive: true })
          : window.confirm(t("js.rem.offAsk"));
      if (!ok) return;
      try {
        // The push address goes with the request (it proves this is the device): read before the subscription ends.
        let browserSub = null;
        if ("serviceWorker" in navigator) {
          const reg = await navigator.serviceWorker.ready;
          browserSub = await reg.pushManager.getSubscription();
        }
        await postJson("/api/notifications/unsubscribe", { device_id: device, endpoint: browserSub ? browserSub.endpoint : "" });
        if (browserSub) await browserSub.unsubscribe();
        // Remembered on this phone: the next visit does not subscribe again (audit P6.7).
        if (window.BPPush && typeof window.BPPush.setOptedOut === "function") window.BPPush.setOptedOut(true);
        else localStorage.setItem("bp_push_opted_out", "1");
        checkStatus();
      } catch (err) {
        console.error("Unsubscribe error:", err);
        message(t("js.rem.offFailed"), true);
      }
    });

    enableNativeBtn.addEventListener("click", async () => {
      if (!window.BPPush || typeof window.BPPush.enableNativePushOneTap !== "function") {
        message(t("js.rem.reopen"), true);
        return;
      }
      enableNativeBtn.disabled = true;
      message("");
      const out = await window.BPPush.enableNativePushOneTap();
      enableNativeBtn.disabled = false;
      message(out.ok ? t("js.rem.lockNow") : out.message || t("js.rem.didNotWork"), !out.ok);
      checkStatus();
    });

    testNativeBtn.addEventListener("click", async () => {
      testNativeBtn.disabled = true;
      message("");
      try {
        const res = await postJson("/api/notifications/test-device", { device_id: device, endpoint: await currentPushEndpoint() });
        message(res.ok && res.data.success ? t("js.rem.testSent") : res.data.error || t("js.rem.testFailed"), !(res.ok && res.data.success));
      } catch (_) {
        message(t("js.reports.noConnection"), true);
      } finally {
        testNativeBtn.disabled = false;
      }
    });

    // ------------------------------------------------------------ the PIN's Show, the taps you can feel
    root.addEventListener("click", (e) => {
      const el = e.target.closest("[data-action]");
      if (!el || !root.contains(el)) return;
      const action = el.getAttribute("data-action");
      if (action === "pin-show") {
        const input = $(el.getAttribute("data-target") || "");
        if (!input) return;
        const showing = input.type === "password";
        input.type = showing ? "text" : "password";
        el.setAttribute("aria-pressed", showing ? "true" : "false");
        el.textContent = showing ? t("common.hide") : t("common.show");
      } else if (action === "haptic-try") {
        const type = el.getAttribute("data-type");
        if (window.BPHaptics && typeof window.BPHaptics.trigger === "function") window.BPHaptics.trigger(type);
        else if (typeof window.triggerHaptic === "function") window.triggerHaptic(type);
      }
    });

    const vibe = $("hapticVibeToggle");
    const sound = $("hapticSoundToggle");
    const haptics = window.BPHaptics || {};
    try {
      vibe.checked = typeof haptics.isEnabled === "function" ? haptics.isEnabled() : localStorage.getItem("bp_haptics_enabled") !== "false";
      // Off unless turned on (public/js/haptics.js).
      sound.checked = typeof haptics.isSoundEnabled === "function" ? haptics.isSoundEnabled() : localStorage.getItem("bp_haptics_sound") === "true";
    } catch (_) {}
    vibe.addEventListener("change", () => {
      if (typeof haptics.setEnabled === "function") haptics.setEnabled(vibe.checked);
      else localStorage.setItem("bp_haptics_enabled", vibe.checked ? "true" : "false");
      if (vibe.checked && typeof haptics.trigger === "function") haptics.trigger("light");
    });
    sound.addEventListener("change", () => {
      if (typeof haptics.setSoundEnabled === "function") haptics.setSoundEnabled(sound.checked);
      else localStorage.setItem("bp_haptics_sound", sound.checked ? "true" : "false");
      if (sound.checked && typeof haptics.trigger === "function") haptics.trigger("light");
    });
  }

  window.BPReminders = { init };
})();
