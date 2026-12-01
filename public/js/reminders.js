/* Reminders (redesign R2.7): the behaviour of views/notification-settings.ejs, the old page's logic in plain words.
   - This phone's state (/api/notifications/subscription-status): reminders on or off, and whether they show on the
     lock screen (Web Push, public/js/notifications.js BPPush), with a test.
   - Turning them on: the name and its PIN (a sign-in), then the subscription; another name the same way; off ends
     this phone's subscription and remembers the opt-out (audit P6.7).
   - Whether a name has a PIN is not public (audit P2.6): this always asks for the PIN.
   - The taps you can feel: vibration and the soft click (public/js/haptics.js BPHaptics), with a try for each.
   window.BPReminders.init(root) runs when the page is set up (script.js's initPageEnhancements). */
(function () {
  "use strict";

  if (window.BPReminders) return;

  const SIGN_IN = "/singer/login?redirect=%2Fnotification-settings";

  function deviceId() {
    if (window.BP_DEVICE_ID) return window.BP_DEVICE_ID;
    try {
      let id = localStorage.getItem("bp_device_id");
      if (!id) {
        id = "dev_" + Date.now().toString(36) + "_" + Math.random().toString(36).substring(2, 9);
        localStorage.setItem("bp_device_id", id);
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
      if (!data.vapidConfigured) note = "Reminders show in the app; the lock screen is not set up on the server yet.";
      else if (support.needsIosInstall) note = "On an iPhone: tap Share, then Add to Home Screen, and open the app from there to see reminders on the lock screen.";
      else if (!support.isSecureContext) note = "The lock screen needs the app's secure address (https).";
      else if (!support.supported) note = "This browser cannot show reminders on the lock screen.";
      else if (support.permission === "denied") note = "This phone blocks notifications for the app. Allow them in the site's settings, then open this page again.";
      else if (data.hasNativePush && support.permission === "granted") {
        note = "They also show on the lock screen, even when the app is closed.";
        nativeBox.classList.add("is-on");
        testNativeBtn.hidden = false;
      } else {
        note = data.subscribed ? "In the app only, for now." : "Choose your name below to turn them on.";
        if (data.subscribed || data.hasSessionSinger) enableNativeBtn.hidden = false;
      }
      show(nativeBox, note);
    }

    function checkStatus() {
      fetch("/api/notifications/subscription-status?device_id=" + encodeURIComponent(device), { credentials: "same-origin" })
        .then((r) => r.json())
        .then((data) => {
          if (!root.isConnected) return;
          root.classList.toggle("is-on", Boolean(data.subscribed));
          statusText.textContent = data.subscribed ? "Reminders are on, for " + data.singer_name : "Reminders are off";
          $("notifEnableSection").hidden = Boolean(data.subscribed);
          $("notifManageSection").hidden = !data.subscribed;
          if (data.subscribed) changeSelect.value = String(data.singer_id || "");
          renderPush(data);
        })
        .catch(() => {
          statusText.textContent = "The reminders' state could not be read. Check the connection.";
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
        errorEl.textContent = "This name has no PIN yet. Ask a coordinator for a setup code, then make your PIN on the ";
        const link = document.createElement("a");
        link.href = SIGN_IN;
        link.textContent = "sign-in page";
        errorEl.appendChild(link);
        errorEl.appendChild(document.createTextNode("."));
        errorEl.hidden = false;
      } else {
        show(errorEl, (data && data.error) || "That PIN did not match. Try again.");
      }
    }

    // The permission is asked inside the tap, then the name and PIN are checked (a sign-in), then this phone is
    // subscribed for that name.
    async function subscribe(singerId, pin, errorEl) {
      try {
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

        const login = await postJson("/api/singer/login", { singer_id: parseInt(singerId, 10), pin });
        if (!login.ok || !login.data.success) {
          pinError(errorEl, login.data);
          return false;
        }
        if (login.data.singer && window.AppShell && typeof window.AppShell.onAuthChange === "function") window.AppShell.onAuthChange(login.data.singer);

        let previous = "";
        try {
          previous = localStorage.getItem("bp_last_push_endpoint") || "";
        } catch (_) {}
        const res = await postJson("/api/notifications/subscribe", { device_id: device, subscription, previous_endpoint: previous });
        if (res.ok && res.data.success) {
          if (subscription && subscription.endpoint) {
            try {
              localStorage.setItem("bp_last_push_endpoint", subscription.endpoint);
            } catch (_) {}
          }
          if (pushNote && !res.data.hasNativePush) message(pushNote, true);
          else if (res.data.hasNativePush) message("Reminders are on, on the lock screen too.");
          return true;
        }
        show(errorEl, res.data.error || "Reminders did not turn on. Try again.");
        return false;
      } catch (err) {
        console.error("Subscription error:", err);
        show(errorEl, "No connection. Try again.");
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
      enableBtn.textContent = "Checking the PIN…";
      const ok = await subscribe(singerSelect.value, $("settingsPinInput").value, $("settingsPinError"));
      enableBtn.textContent = "Turn on reminders";
      enableBtn.disabled = false;
      if (ok) checkStatus();
    });

    changeBtn.addEventListener("click", async () => {
      if (!changeSelect.value || $("settingsChangePinInput").value.length !== 4) return;
      changeBtn.disabled = true;
      changeBtn.textContent = "Checking the PIN…";
      const ok = await subscribe(changeSelect.value, $("settingsChangePinInput").value, $("settingsChangePinError"));
      changeBtn.textContent = "Change the name";
      changeBtn.disabled = false;
      if (ok) checkStatus();
    });

    disableBtn.addEventListener("click", async () => {
      const ok =
        window.BPUI && typeof window.BPUI.confirm === "function"
          ? await window.BPUI.confirm({ title: "Turn off reminders on this phone?", message: "You can turn them on again here.", confirmText: "Turn off", isDestructive: true })
          : window.confirm("Turn off reminders on this phone?");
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
        message("Reminders did not turn off. Try again.", true);
      }
    });

    enableNativeBtn.addEventListener("click", async () => {
      if (!window.BPPush || typeof window.BPPush.enableNativePushOneTap !== "function") {
        message("Open this page again, then try once more.", true);
        return;
      }
      enableNativeBtn.disabled = true;
      message("");
      const out = await window.BPPush.enableNativePushOneTap();
      enableNativeBtn.disabled = false;
      message(out.ok ? "They show on the lock screen now." : out.message || "That did not work. Try again.", !out.ok);
      checkStatus();
    });

    testNativeBtn.addEventListener("click", async () => {
      testNativeBtn.disabled = true;
      message("");
      try {
        const res = await postJson("/api/notifications/test-device", { device_id: device, endpoint: await currentPushEndpoint() });
        message(res.ok && res.data.success ? "A test is on its way: look at the lock screen." : res.data.error || "The test did not go.", !(res.ok && res.data.success));
      } catch (_) {
        message("No connection. Try again.", true);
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
        el.textContent = showing ? "Hide" : "Show";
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
