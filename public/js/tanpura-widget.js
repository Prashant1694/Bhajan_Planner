/* The floating tanpura widget's behaviour (views/partials/tanpura-widget.ejs, used where the Songbook, Mark or a bhajan's
   page is opened outside the app shell): its inline script moved to a file as it was (redesign R6.1: no inline script
   anywhere). The widget and this file go with the old players in R6.2. */
function updateTanpuraOpenDirection() {
  var widget = document.getElementById('tanpuraFloatingWidget');
  if (!widget) return;
  var rect = widget.getBoundingClientRect();
  var isBottomHalf = rect.top > (window.innerHeight / 2);
  if (isBottomHalf) {
    widget.classList.add('open-up');
    widget.classList.remove('open-down');
  } else {
    widget.classList.add('open-down');
    widget.classList.remove('open-up');
  }
}

function toggleTanpuraDrawer(forceOpen) {
  var widget = document.getElementById('tanpuraFloatingWidget');
  if (!widget) return;
  updateTanpuraOpenDirection();
  if (typeof forceOpen === 'boolean') {
    widget.classList.toggle('expanded', forceOpen);
  } else {
    widget.classList.toggle('expanded');
  }
}

function selectTanpuraPitch(p) {
  if (window.BhajanTanpura) {
    window.BhajanTanpura.setPitch(p);
  }
}

function setTanpuraFirstStr(s) {
  if (window.BhajanTanpura) {
    window.BhajanTanpura.setFirstString(s);
  }
}

// --- The controls: pitch, first string, volume, string-change speed (no inline handlers: redesign R1.7) ---
// Listened for on the document, once: the controls work where they are, in this widget's drawer on a standalone
// page or in the app shell's player sheet (public/js/ui/now-playing.js moves the drawer there).
(function () {
  if (window.__tanpuraControlsBound) return;
  window.__tanpuraControlsBound = true;
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    var pitchBtn = t.closest('.tanpura-pitch-btn[data-pitch]');
    if (pitchBtn) return selectTanpuraPitch(pitchBtn.getAttribute('data-pitch'));
    var stringBtn = t.closest('.tanpura-first-str-btn[data-string]');
    if (stringBtn) return setTanpuraFirstStr(stringBtn.getAttribute('data-string'));
    if (t.closest('[data-tanpura-close]')) toggleTanpuraDrawer(false);
  });
  document.addEventListener('input', function (e) {
    var el = e.target;
    if (!el || !window.BhajanTanpura) return;
    if (el.id === 'tanpuraVolumeRange') window.BhajanTanpura.setVolume(parseFloat(el.value));
    else if (el.id === 'tanpuraTransitionRange') window.BhajanTanpura.setTransitionSpeed(parseInt(el.value, 10));
  });
})();

// --- Movable & Edge-Snapping Widget Controller ---
(function () {
  var widget = document.querySelector('body > #tanpuraFloatingWidget') || document.getElementById('tanpuraFloatingWidget');
  if (!widget || widget.dataset.tanpuraBound === '1') return;
  widget.dataset.tanpuraBound = '1';

  var pill = widget.querySelector('#tanpuraMiniPill') || document.getElementById('tanpuraMiniPill');
  var playBtn = widget.querySelector('#tanpuraPlayPauseBtn') || document.getElementById('tanpuraPlayPauseBtn');
  if (!pill) return;

  var isPointerDown = false;
  var isDragging = false;
  var startX = 0;
  var startY = 0;
  var initialTop = 0;
  var initialLeft = 0;
  var movedDist = 0;
  var touchedPlayBtn = false;
  var lastPlayToggle = 0;

  function clampTanpuraTop(rawTop) {
    var minTop = 68;
    var bottomClearance = window.innerWidth <= 1024 ? 132 : 80;
    var maxTop = Math.max(minTop, window.innerHeight - bottomClearance);
    return Math.max(minTop, Math.min(maxTop, rawTop));
  }

  function clampTanpuraPosition() {
    if (widget.style.top && widget.style.top !== 'auto') {
      var parsedTop = parseFloat(widget.style.top);
      if (!isNaN(parsedTop)) {
        widget.style.top = clampTanpuraTop(parsedTop) + 'px';
      }
    }
    updateTanpuraOpenDirection();
  }

  // Restore saved position from localStorage
  try {
    var saved = localStorage.getItem('bp_tanpura_dock_pos');
    if (saved) {
      var parsed = JSON.parse(saved);
      if (parsed.side === 'left') {
        widget.classList.add('dock-left');
        widget.classList.remove('dock-right');
        widget.style.left = '0px';
        widget.style.right = 'auto';
      } else {
        widget.classList.add('dock-right');
        widget.classList.remove('dock-left');
        widget.style.right = '0px';
        widget.style.left = 'auto';
      }
      if (typeof parsed.top === 'number') {
        widget.style.top = clampTanpuraTop(parsed.top) + 'px';
        widget.style.bottom = 'auto';
      }
    } else {
      widget.classList.add('dock-right');
    }
  } catch (_) {
    widget.classList.add('dock-right');
  }
  clampTanpuraPosition();

  // Prevent default click on playBtn since tap gesture is handled in pointerup
  if (playBtn) {
    playBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      e.preventDefault();
    });
  }

  // Drag handling via Pointer Events (works on entire mini-pill including sticking-out play button)
  pill.addEventListener('pointerdown', function (e) {
    isPointerDown = true;
    isDragging = false;
    movedDist = 0;
    startX = e.clientX;
    startY = e.clientY;
    touchedPlayBtn = Boolean(e.target.closest('.tanpura-pill-play-btn'));

    var rect = widget.getBoundingClientRect();
    initialTop = rect.top;
    initialLeft = rect.left;

    try { pill.setPointerCapture(e.pointerId); } catch (_) {}
  });

  pill.addEventListener('pointermove', function (e) {
    if (!isPointerDown) return;
    var dx = e.clientX - startX;
    var dy = e.clientY - startY;
    movedDist = Math.sqrt(dx * dx + dy * dy);

    if (movedDist > 6 && !isDragging) {
      isDragging = true;
      widget.classList.add('is-dragging');
      widget.classList.remove('expanded'); // Close drawer when dragging begins
    }

    if (isDragging) {
      var newTop = initialTop + dy;
      var newLeft = initialLeft + dx;
      var maxTop = window.innerHeight - 70;
      var maxLeft = window.innerWidth - pill.offsetWidth;

      widget.style.top = Math.max(20, Math.min(maxTop, newTop)) + 'px';
      widget.style.left = Math.max(0, Math.min(maxLeft, newLeft)) + 'px';
      widget.style.right = 'auto';
      widget.style.bottom = 'auto';
    }
  });

  function finishDrag(e) {
    if (!isPointerDown) return;
    isPointerDown = false;

    try { pill.releasePointerCapture(e.pointerId); } catch (_) {}
    widget.classList.remove('is-dragging');

    if (isDragging) {
      isDragging = false;
      var rect = widget.getBoundingClientRect();
      var centerPoint = rect.left + rect.width / 2;
      var snapToLeft = centerPoint < (window.innerWidth / 2);
      var finalTop = clampTanpuraTop(rect.top);

      if (snapToLeft) {
        widget.classList.add('dock-left');
        widget.classList.remove('dock-right');
        widget.style.left = '0px';
        widget.style.right = 'auto';
      } else {
        widget.classList.add('dock-right');
        widget.classList.remove('dock-left');
        widget.style.right = '0px';
        widget.style.left = 'auto';
      }

      widget.style.top = finalTop + 'px';
      widget.style.bottom = 'auto';
      updateTanpuraOpenDirection();

      try {
        localStorage.setItem('bp_tanpura_dock_pos', JSON.stringify({
          side: snapToLeft ? 'left' : 'right',
          top: finalTop
        }));
      } catch (_) {}
    } else {
      // Pure tap without dragging
      if (touchedPlayBtn) {
        var now = Date.now();
        if (now - lastPlayToggle > 250) {
          lastPlayToggle = now;
          if (window.BhajanTanpura) window.BhajanTanpura.toggle();
        }
      } else {
        toggleTanpuraDrawer();
      }
    }
  }

  pill.addEventListener('pointerup', finishDrag);
  pill.addEventListener('pointercancel', finishDrag);

  // Click / Tap Outside: automatically closes drawer and docks into edge
  document.addEventListener('pointerdown', function (e) {
    if (widget.classList.contains('expanded')) {
      if (!widget.contains(e.target)) {
        toggleTanpuraDrawer(false);
      }
    }
  });

  // Keyboard support (Escape closes drawer)
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && widget.classList.contains('expanded')) {
      toggleTanpuraDrawer(false);
    }
  });

  window.addEventListener('resize', clampTanpuraPosition);
  window.addEventListener('orientationchange', clampTanpuraPosition);
})();
