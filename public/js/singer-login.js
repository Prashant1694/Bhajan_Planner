/* The welcome screen's sign-in (views/singer-login.ejs): its inline script moved to a file (redesign R6.1: no inline
   script anywhere), unchanged otherwise: the singer's name, then the 4-digit PIN (a first PIN with the setup code from
   a coordinator), /api/singer/login. window.BPSingerLogin.init(root) runs when the page is set up (script.js's
   initPageEnhancements): on the first load and each time the app shell mounts the page. */
(function () {
  "use strict";

  if (window.BPSingerLogin) return;

  // A phrase in the page's language (multilingual module: public/js/ui/i18n.js).
  const t = (key, params) => (window.BPI18n ? window.BPI18n.t(key, params) : key);

  function init(scope) {
    const where = scope || document;
    const root = where.matches && where.matches("[data-singer-login-root]") ? where : where.querySelector("[data-singer-login-root]:not([data-initialized])");
    if (!root || root.hasAttribute("data-initialized")) return;
    root.setAttribute("data-initialized", "true");


    // Whether a name has a PIN is not sent to the page (audit P2.6). The page asks for the PIN; the
    // first sign-in uses the one-time setup code from a coordinator ("First time here?").
    let setupMode = false;
    // While making a first PIN: the PIN chosen, kept while it is typed a second time.
    let firstPin = '';
    let busy = false;

    const part = (role) => root.querySelector('[data-role="' + role + '"]');
    const alertBox = part('login-alert-box');
    const form = part('singer-login-form');
    const redirectInput = part('login-redirect');
    const greeting = part('greeting');
    const known = part('known-singer');
    const knownName = part('known-name');
    const knownInitial = part('known-initial');
    const notYou = part('not-you');
    const nameField = part('name-field');
    const singerSelect = part('singer-select');
    const pinSection = part('pin-section');
    const pinTitle = part('pin-title');
    const pinSubtitle = part('pin-subtitle');
    const pinBox = part('pin-box');
    const pinInput = part('singer-pin');
    const setupGroup = part('setup-group');
    const setupInput = part('setup-code');
    const setupToggle = part('setup-toggle');
    const btn = part('login-submit-btn');

    function showAlert(msg, type) {
      if (!alertBox) return;
      alertBox.textContent = msg;
      alertBox.classList.toggle('is-ok', type !== 'error');
      alertBox.hidden = false;
    }

    function hideAlert() {
      if (alertBox) alertBox.hidden = true;
    }

    // Empties the pad: its hidden field, its dots and what it told a screen reader.
    function clearPin() {
      if (pinInput) pinInput.value = '';
      root.querySelectorAll('.sd-pin__dot').forEach((dot) => dot.classList.remove('is-filled'));
      const status = root.querySelector('[data-pin-status]');
      if (status) status.textContent = '';
    }

    function selectedName() {
      const opt = singerSelect ? singerSelect.options[singerSelect.selectedIndex] : null;
      return opt && opt.value ? opt.text.split('(')[0].trim() : '';
    }

    function submitLabel() {
      return setupMode ? t('js.signin.makePin') : t('common.signIn');
    }

    function applyMode() {
      const name = selectedName();
      if (setupMode) {
        if (pinTitle) pinTitle.textContent = firstPin ? t('js.signin.again') : t('js.signin.choosePin');
        if (pinSubtitle) {
          pinSubtitle.textContent = firstPin
            ? t('js.signin.againWhy')
            : name ? t('js.signin.setupStepsFor', { name: name }) : t('js.signin.setupSteps');
        }
        if (setupGroup) setupGroup.hidden = false;
        if (setupInput) setupInput.setAttribute('required', 'required');
        if (setupToggle) setupToggle.textContent = t('js.signin.havePin');
      } else {
        if (pinTitle) pinTitle.textContent = t('common.pin.label');
        if (pinSubtitle) pinSubtitle.textContent = name ? t('js.signin.typePinFor', { name: name }) : t('js.signin.typePin');
        if (setupGroup) setupGroup.hidden = true;
        if (setupInput) setupInput.removeAttribute('required');
        if (setupToggle) setupToggle.textContent = t('js.signin.haveCode');
      }
      if (btn && !busy && singerSelect && singerSelect.value) btn.textContent = submitLabel();
    }

    // Only on screen: the app may load this page in a tab that is not showing.
    function onScreen() {
      const pane = root.closest('.shell-pane');
      return Boolean(pinBox) && (!pane || pane.classList.contains('active-pane'));
    }

    function focusPad() {
      if (onScreen()) setTimeout(() => pinBox.focus({ preventScroll: true }), 60);
    }

    // On a phone the pad starts below the fold: bring it into view (above the dock: the pane's scroll padding).
    function revealPad() {
      if (!onScreen()) return;
      const still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      setTimeout(() => pinBox.scrollIntoView({ block: 'nearest', behavior: still ? 'auto' : 'smooth' }), 80);
    }

    // focus: move to the pad (after a name is chosen; not when the page opens, where typing reaches the pad anyway).
    function onSingerSelected(singerId, focus) {
      hideAlert();
      clearPin();
      firstPin = '';
      setupMode = false;
      if (setupInput) setupInput.value = '';

      if (!singerId) {
        if (pinSection) pinSection.hidden = true;
        if (btn) {
          btn.disabled = true;
          btn.textContent = t('js.signin.chooseToContinue');
        }
        return;
      }

      if (pinSection) pinSection.hidden = false;
      if (btn) btn.disabled = false;
      applyMode();
      revealPad();
      if (focus !== false) focusPad();
    }

    // The name used on this device last time, if it is still in the list: "Sai Ram! Welcome back".
    function showKnownSinger() {
      let savedId = '';
      try {
        savedId = localStorage.getItem('bp_singer_id') || '';
      } catch (_) {}
      if (!savedId || !singerSelect || !singerSelect.querySelector('option[value="' + CSS.escape(savedId) + '"]')) return;
      singerSelect.value = savedId;
      const name = selectedName();
      if (knownName) knownName.textContent = name;
      if (knownInitial) knownInitial.textContent = name.charAt(0).toUpperCase();
      if (known) known.hidden = false;
      if (nameField) nameField.hidden = true;
      if (greeting) greeting.textContent = t('js.signin.welcomeBack');
      onSingerSelected(savedId, false);
    }

    async function handleSingerLogin() {
      if (busy) return;
      hideAlert();

      const singerId = singerSelect ? singerSelect.value : '';
      const pin = setupMode ? firstPin : (pinInput ? pinInput.value : '');
      const confirmPinVal = setupMode && pinInput ? pinInput.value : '';
      const setupCode = setupInput ? setupInput.value.trim() : '';
      const redirect = redirectInput ? redirectInput.value : '';

      if (!singerId) {
        showAlert(t('js.signin.nameFirst'), 'error');
        return;
      }
      if (setupMode && !setupCode) {
        showAlert(t('js.signin.codeFirst'), 'error');
        if (setupInput) setupInput.focus();
        return;
      }
      if (!/^\d{4}$/.test(pin) || (setupMode && !/^\d{4}$/.test(confirmPinVal))) {
        showAlert(setupMode ? t('js.signin.newPinTwice') : t('js.signin.allDigits'), 'error');
        focusPad();
        return;
      }
      if (setupMode && pin !== confirmPinVal) {
        firstPin = '';
        clearPin();
        applyMode();
        showAlert(t('js.signin.notSame'), 'error');
        focusPad();
        return;
      }

      busy = true;
      if (btn) {
        btn.disabled = true;
        btn.textContent = t('js.signin.checking');
      }

      try {
        const body = { singer_id: singerId, pin: pin, redirect: redirect };
        if (setupMode) {
          body.setup_code = setupCode;
          body.confirm_pin = confirmPinVal;
        }
        const res = await fetch('/api/singer/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });

        const data = await res.json();

        if (!res.ok) {
          // A name without a PIN yet: switch to making it with the setup code.
          if (data && data.needsSetupCode && !setupMode) setupMode = true;
          throw new Error((data && data.error) || t('js.signin.failed'));
        }

        // Save singer name in localStorage & sync Single-DOM AppShell
        try {
          localStorage.setItem('bp_singer_id', data.singer.id);
          localStorage.setItem('bp_singer_name', data.singer.name);
          localStorage.setItem('bp_singer_gender', data.singer.gender || '');
          localStorage.setItem('bp_singer_login_time', Date.now());
        } catch (_) {}

        let target = data.redirect || '/my-hub';
        if (data.showIntro) {
          target = '/my-hub?welcome=true&redirect=' + encodeURIComponent(data.redirect || '/submit-form');
        }

        if (window.AppShell && typeof window.AppShell.onAuthChange === 'function') {
          window.AppShell.onAuthChange(data.singer);
          window.AppShell.navigate(target, { replace: true, forceReload: true });
          return;
        }

        window.location.href = target;
      } catch (err) {
        busy = false;
        firstPin = '';
        clearPin();
        applyMode();
        showAlert(err.message, 'error');
        if (btn) {
          btn.disabled = false;
          btn.textContent = submitLabel();
        }
        focusPad();
      }
    }

    if (singerSelect) {
      singerSelect.addEventListener('change', function() {
        onSingerSelected(this.value);
      });
    }

    // A long list of names: a few letters narrow it, and the one name found is chosen (release plan S7c). The other
    // options are taken out and put back in their order (a hidden option still shows in some phones' pickers).
    const nameFind = part('name-find');
    const nameHint = part('name-hint');
    const hintText = nameHint ? nameHint.textContent : '';
    const allNames = singerSelect ? Array.from(singerSelect.options).filter((o) => o.value) : [];
    const plain = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

    function findNames() {
      const q = plain(nameFind.value);
      const shown = q ? allNames.filter((o) => plain(o.textContent).includes(q)) : allNames;
      const chosen = singerSelect.value;
      allNames.forEach((o) => o.remove());
      shown.forEach((o) => singerSelect.appendChild(o));
      if (nameHint) nameHint.textContent = !q ? hintText : shown.length ? t('js.signin.findSome', { count: shown.length }) : t('js.signin.findNone');
      if (q && shown.length === 1) {
        singerSelect.value = shown[0].value;
        if (chosen !== shown[0].value) onSingerSelected(shown[0].value, false);
      } else if (shown.some((o) => o.value === chosen)) {
        singerSelect.value = chosen;
      } else {
        singerSelect.value = '';
        if (chosen) onSingerSelected('');
      }
    }

    if (nameFind && singerSelect && allNames.length >= 8) {
      nameFind.hidden = false;
      nameFind.addEventListener('input', findNames);
      // Enter in the box is not a sign-in: with the name chosen, it goes to the pad.
      nameFind.addEventListener('keydown', function(e) {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        if (singerSelect.value) focusPad();
      });
    }

    // "Forgot your PIN? Ask for a new one" (release plan S7c): a ticket to the coordinators, who give a setup code.
    const pinReset = part('pin-reset');
    if (pinReset) {
      pinReset.addEventListener('click', async function() {
        const singerId = singerSelect ? singerSelect.value : '';
        if (!singerId || busy) return;
        const name = selectedName();
        const ok =
          window.BPUI && typeof window.BPUI.confirm === 'function'
            ? await window.BPUI.confirm({ title: t('js.signin.resetAsk', { name: name }), message: t('js.signin.resetText'), confirmText: t('js.signin.resetSend') })
            : window.confirm(t('js.signin.resetAsk', { name: name }));
        if (!ok) return;
        pinReset.disabled = true;
        try {
          const res = await fetch('/api/singer/pin-reset-request', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ singer_id: singerId })
          });
          const data = await res.json().catch(() => ({}));
          showAlert((data && (data.message || data.error)) || t('js.reports.noConnection'), res.ok ? 'ok' : 'error');
        } catch (_) {
          showAlert(t('js.reports.noConnection'), 'error');
        }
        pinReset.disabled = false;
      });
    }

    if (notYou) {
      notYou.addEventListener('click', function() {
        if (known) known.hidden = true;
        if (nameField) nameField.hidden = false;
        if (greeting) greeting.textContent = t('js.signin.welcome');
        if (singerSelect) {
          singerSelect.value = '';
          singerSelect.focus();
        }
        onSingerSelected('');
      });
    }

    if (setupToggle) {
      setupToggle.addEventListener('click', function() {
        setupMode = !setupMode;
        firstPin = '';
        clearPin();
        hideAlert();
        applyMode();
        if (setupMode && setupInput) setTimeout(() => setupInput.focus(), 50);
        else focusPad();
      });
    }

    // Four numbers on the pad (ui.js fires bp:pin): sign in, or, making a first PIN, ask for it a second time.
    if (pinBox) {
      pinBox.addEventListener('bp:pin', function(e) {
        if (busy) return;
        if (setupMode && !firstPin) {
          firstPin = e.detail.pin;
          clearPin();
          applyMode();
          return;
        }
        handleSingerLogin();
      });
    }

    if (form) {
      form.addEventListener('submit', function(e) {
        e.preventDefault();
        handleSingerLogin();
      });
    }

    showKnownSinger();
  }

  window.BPSingerLogin = { init };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => init(document));
  else init(document);
})();
