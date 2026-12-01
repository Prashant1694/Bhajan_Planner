/* The Diwali sequence editor (redesign R4.6; views/diwali/sequence-editor.ejs): the old page's inline script, now a
   file with no inline handler. Each sequence's date, session (morning or evening) and musicians save as they are set;
   a bhajan moves by its arrows, by "Move to" or by dragging its handle (touch and mouse, within a sequence or to
   another; the page's scroller follows the pointer near its edges); manual sequences take bhajans from the pool;
   Finalize, Unfinalize and Delete ask first. Cards or a table (the table on a wide screen only), remembered on this
   device. Requests go through window.diwaliPost (public/js/diwali.js). */
(function () {
  "use strict";

  const root = document.getElementById("diwaliSequenceEditor");
  if (!root || root.getAttribute("data-ready") === "1") return;
  root.setAttribute("data-ready", "1");

  function say(text) {
    if (window.BPUI && window.BPUI.toast) window.BPUI.toast(text);
    else window.alert(text);
  }
  function ask(message, isDestructive) {
    if (window.BPUI && window.BPUI.confirm) return window.BPUI.confirm({ message, isDestructive: Boolean(isDestructive) });
    return Promise.resolve(window.confirm(message));
  }
  async function post(url, payload) {
    const response = await window.diwaliPost(url, payload);
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.success) throw new Error(result.error || "");
    return result;
  }
  const failed = (what, error) => say(`${what}${error && error.message ? `: ${error.message}` : "."}`);

  // ---------- Finalize, unfinalize, manual sequences ----------
  async function unfinalizeSeq(sequenceId, sequenceNumber) {
    if (!(await ask(`Unfinalize sequence ${sequenceNumber}? It can be changed again; its bhajans, date and musicians stay as they are.`))) return;
    try {
      await post(`/admin/diwali/sequence/unfinalize/${sequenceId}`);
      window.location.reload();
    } catch (error) {
      failed("The sequence was not unfinalized", error);
    }
  }

  async function finalizeSeq(sequenceId, sequenceNumber) {
    if (!(await ask(`Finalize sequence ${sequenceNumber}? It cannot be changed until it is unfinalized.`))) return;
    try {
      await post(`/admin/diwali/sequence/finalize/${sequenceId}`);
      window.location.reload();
    } catch (error) {
      failed("The sequence was not finalized", error);
    }
  }

  async function createManualDiwaliSequence() {
    try {
      await post("/admin/diwali/sequence/manual/create");
      window.location.reload();
    } catch (error) {
      failed("The manual sequence was not made", error);
    }
  }

  async function addBhajansToManualSequence(sequenceId) {
    const select = document.getElementById(`manualPool-${sequenceId}`);
    const participantBhajanIds = Array.from((select && select.selectedOptions) || []).map((option) => Number(option.value));
    if (!participantBhajanIds.length) {
      say("Choose one or more bhajans from the list first.");
      if (select) select.focus();
      return;
    }
    try {
      await post("/admin/diwali/sequence/manual/add-bhajans", { sequenceId, participantBhajanIds });
      window.location.reload();
    } catch (error) {
      failed("The bhajans were not added", error);
    }
  }

  async function removeBhajanFromManualSequence(sequenceId, entryId) {
    if (!(await ask("Take this bhajan out of the manual sequence? It goes back to the list of bhajans to add.", true))) return;
    try {
      await post("/admin/diwali/sequence/manual/remove-bhajan", { sequenceId, entryId });
      window.location.reload();
    } catch (error) {
      failed("The bhajan was not taken out", error);
    }
  }

  // ---------- A sequence's date, session and musicians (each saves when it is set) ----------
  async function saveSetting(input, status, url, payload, words) {
    const previousValue = input.dataset.savedValue ?? "";
    if (input.dataset.saving === "true") return;
    input.dataset.saving = "true";
    input.disabled = true;
    if (status) status.textContent = "Saving…";
    try {
      await post(url, payload);
      input.dataset.savedValue = input.value;
      if (status) status.textContent = "Saved";
    } catch (error) {
      input.value = previousValue;
      if (status) status.textContent = "Not saved";
      failed(`The ${words} was not saved`, error);
    } finally {
      delete input.dataset.saving;
      input.disabled = false;
    }
  }

  function onDateChanged(sequenceId, dateVal) {
    const input = document.getElementById(`seqDate-${sequenceId}`);
    if (input) saveSetting(input, document.getElementById(`dateStatus-${sequenceId}`), "/admin/diwali/sequence/assign-date", { sequenceId, assignedDate: dateVal }, "date");
  }

  function onSessionPeriodChanged(sequenceId, sessionPeriod) {
    const input = document.getElementById(`seqPeriod-${sequenceId}`);
    if (input) saveSetting(input, document.getElementById(`periodStatus-${sequenceId}`), "/admin/diwali/sequence/assign-period", { sequenceId, sessionPeriod }, "session");
  }

  async function saveSequenceMusicians(sequenceId, button) {
    const harmoniumInput = document.getElementById(`harmoniumPlayer-${sequenceId}`);
    const tablaInput = document.getElementById(`tablaPlayer-${sequenceId}`);
    const status = document.getElementById(`musicianStatus-${sequenceId}`);
    const harmoniumPlayer = (harmoniumInput && harmoniumInput.value.trim()) || "";
    const tablaPlayer = (tablaInput && tablaInput.value.trim()) || "";
    if (!harmoniumPlayer || !tablaPlayer) {
      if (status) status.textContent = "Both are needed: the harmonium player and the tabla player.";
      const empty = !harmoniumPlayer ? harmoniumInput : tablaInput;
      if (empty) empty.focus();
      return;
    }
    if (button) button.disabled = true;
    if (status) status.textContent = "Saving…";
    try {
      await post("/admin/diwali/sequence/assign-musicians", { sequenceId, harmoniumPlayer, tablaPlayer });
      if (status) status.textContent = "The players are saved.";
    } catch (error) {
      if (status) status.textContent = "Not saved.";
      failed("The players were not saved", error);
    } finally {
      if (button) button.disabled = false;
    }
  }

  // ---------- Moving a bhajan: arrows, "Move to" ----------
  function renumber(list) {
    if (!list) return;
    Array.from(list.querySelectorAll(".sequence-entry-card")).forEach((card, index) => {
      const badge = card.querySelector(".order-badge");
      if (badge) badge.textContent = `${index + 1}.`;
      card.dataset.seqId = list.dataset.seqId;
    });
    const count = document.getElementById(`seq-count-${list.dataset.seqId}`);
    if (count) count.textContent = String(list.querySelectorAll(".sequence-entry-card").length);
  }

  async function moveItemOrder(sequenceId, entryId, delta, button) {
    const container = document.getElementById(`seq-list-${sequenceId}`);
    if (!container || container.dataset.saving === "true") return;
    const originalOrder = Array.from(container.querySelectorAll(".sequence-entry-card"));
    const idx = originalOrder.findIndex((c) => c.dataset.entryId === String(entryId));
    const targetIdx = idx + delta;
    if (idx === -1 || targetIdx < 0 || targetIdx >= originalOrder.length) return;
    const currentCard = originalOrder[idx];
    const targetCard = originalOrder[targetIdx];
    if (delta === -1) container.insertBefore(currentCard, targetCard);
    else container.insertBefore(targetCard, currentCard);
    renumber(container);
    const orderedIds = Array.from(container.querySelectorAll(".sequence-entry-card")).map((c) => c.dataset.entryId);

    // Saved once; the old order comes back if the server refuses it.
    container.dataset.saving = "true";
    const buttons = Array.from((container.closest(".sequence-column-card") || container).querySelectorAll("button"));
    buttons.forEach((b) => {
      b.disabled = true;
    });
    try {
      await post("/admin/diwali/sequence/save-order", { sequenceId, orderedEntryIds: orderedIds });
      syncCardAndTableLists();
    } catch (error) {
      originalOrder.forEach((card) => container.appendChild(card));
      renumber(container);
      failed("The new order was not saved", error);
    } finally {
      delete container.dataset.saving;
      buttons.forEach((b) => {
        b.disabled = false;
      });
      if (button && button.isConnected) button.focus();
    }
  }

  async function moveEntryToSeq(entryId, targetSequenceId, select) {
    if (!targetSequenceId) return;
    try {
      await post("/admin/diwali/sequence/move-entry", { entryId, targetSequenceId });
      window.location.reload();
    } catch (error) {
      if (select) select.value = "";
      failed("The bhajan was not moved", error);
    }
  }

  // ---------- Cards or a table (the table on a wide screen only) ----------
  const WIDE = "(min-width: 769px)";
  function setDiwaliSequenceView(mode) {
    const nextMode = mode === "table" && window.matchMedia(WIDE).matches ? "table" : "cards";
    root.dataset.sequenceView = nextMode;
    try {
      window.localStorage.setItem("diwali-sequence-view", nextMode);
    } catch (_) {
      /* storage may be off */
    }
    document.querySelectorAll("[data-sequence-view-button]").forEach((button) => {
      const active = button.dataset.sequenceViewButton === nextMode;
      button.classList.toggle("sd-chip--on", active);
      button.setAttribute("aria-pressed", String(active));
    });
  }

  function initDiwaliSequenceView() {
    let saved = "cards";
    try {
      saved = window.localStorage.getItem("diwali-sequence-view") || "cards";
    } catch (_) {
      /* storage may be off */
    }
    setDiwaliSequenceView(saved);
    window.addEventListener(
      "resize",
      () => {
        if (!window.matchMedia(WIDE).matches && root.dataset.sequenceView === "table") setDiwaliSequenceView("cards");
      },
      { passive: true }
    );
  }

  // The cards and the table hold the same bhajans: after a move in one, the other follows.
  const board = document.querySelector(".sequences-board-grid");
  function syncCardAndTableLists() {
    if (!board) return;
    const activeClass = root.dataset.sequenceView === "table" ? ".sequence-view-table" : ".sequence-view-cards";
    const inactiveClass = root.dataset.sequenceView === "table" ? ".sequence-view-cards" : ".sequence-view-table";
    const activeLists = Array.from(board.querySelectorAll(`${activeClass} .sequence-entries-list`));
    const inactiveLists = Array.from(board.querySelectorAll(`${inactiveClass} .sequence-entries-list`));
    const inactiveEntries = new Map();
    inactiveLists.forEach((list) => list.querySelectorAll(".sequence-entry-card").forEach((card) => inactiveEntries.set(card.dataset.entryId, card)));
    activeLists.forEach((activeList) => {
      const inactiveList = inactiveLists.find((list) => list.dataset.seqId === activeList.dataset.seqId);
      if (!inactiveList) return;
      const placeholder = inactiveList.querySelector(".sequence-table-drop-placeholder");
      Array.from(activeList.querySelectorAll(".sequence-entry-card")).forEach((card) => {
        const twin = inactiveEntries.get(card.dataset.entryId);
        if (twin) inactiveList.insertBefore(twin, placeholder || null);
      });
    });
    board.querySelectorAll(".sequence-entries-list").forEach(renumber);
  }

  // ---------- Dragging by the handle (touch and mouse) ----------
  // The admin pages scroll inside their frame (#adminMain, or .page-body on a phone), not the window.
  function scrollerOf(el) {
    for (let node = el && el.parentElement; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) return node;
    }
    return null;
  }

  function initDiwaliSequenceDragDrop() {
    if (!board || board.dataset.dragReady === "true") return;
    board.dataset.dragReady = "true";
    let drag = null;
    let dragStarted = false;
    let autoScrollFrame = null;

    function updateDragTarget(clientX, clientY) {
      const element = document.elementFromPoint(clientX, clientY);
      const list = element && element.closest(".sequence-entries-list");
      if (!list || !board.contains(list) || list.closest('[data-finalized="true"]')) return;
      placeDraggedCard(list, element.closest(".sequence-entry-card"), clientY);
    }

    function autoScrollWhileDragging() {
      if (!drag || !dragStarted) {
        autoScrollFrame = null;
        return;
      }
      const edge = 92;
      const box = drag.scroller ? drag.scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      const y = drag.lastClientY;
      let scrollDelta = 0;
      if (y < box.top + edge) scrollDelta = -Math.max(2, Math.ceil((box.top + edge - y) / 5));
      else if (y > box.bottom - edge) scrollDelta = Math.max(2, Math.ceil((y - (box.bottom - edge)) / 5));
      if (scrollDelta) {
        if (drag.scroller) drag.scroller.scrollBy({ top: scrollDelta, left: 0, behavior: "auto" });
        else window.scrollBy({ top: scrollDelta, left: 0, behavior: "auto" });
        updateDragTarget(drag.lastClientX, drag.lastClientY);
      }
      autoScrollFrame = window.requestAnimationFrame(autoScrollWhileDragging);
    }

    function placeDraggedCard(list, targetCard, y) {
      if (!list || !drag || !drag.card) return;
      const placeholder = list.querySelector(".sequence-table-drop-placeholder");
      if (targetCard && targetCard !== drag.card && targetCard.parentElement === list) {
        const rect = targetCard.getBoundingClientRect();
        const insertAfter = y > rect.top + rect.height / 2;
        list.insertBefore(drag.card, insertAfter ? targetCard.nextSibling : targetCard);
      } else if (!targetCard) {
        list.insertBefore(drag.card, placeholder || null);
      }
      board.querySelectorAll(".sequence-entries-list").forEach(renumber);
    }

    async function saveListOrder(list) {
      const sequenceId = Number(list.dataset.seqId);
      const orderedEntryIds = Array.from(list.querySelectorAll(".sequence-entry-card")).map((card) => card.dataset.entryId);
      await post("/admin/diwali/sequence/save-order", { sequenceId, orderedEntryIds });
    }

    board.addEventListener("pointerdown", (event) => {
      const handle = event.target.closest(".sequence-drag-handle");
      if (!handle || event.button > 0) return;
      const card = handle.closest(".sequence-entry-card");
      const list = card && card.closest(".sequence-entries-list");
      if (!card || !list) return;
      drag = {
        card,
        sourceList: list,
        originalNextSibling: card.nextSibling,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        scroller: scrollerOf(board)
      };
      dragStarted = false;
    });

    document.addEventListener(
      "pointermove",
      (event) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
        if (!dragStarted && distance < 6) return;
        dragStarted = true;
        drag.lastClientX = event.clientX;
        drag.lastClientY = event.clientY;
        event.preventDefault();
        drag.card.classList.add("is-dragging");
        updateDragTarget(event.clientX, event.clientY);
        if (autoScrollFrame === null) autoScrollFrame = window.requestAnimationFrame(autoScrollWhileDragging);
      },
      { passive: false }
    );

    async function finishDrag(event) {
      if (!drag || (event && event.pointerId !== drag.pointerId)) return;
      const state = drag;
      drag = null;
      if (autoScrollFrame !== null) window.cancelAnimationFrame(autoScrollFrame);
      autoScrollFrame = null;
      state.card.classList.remove("is-dragging");
      if (!dragStarted) return;
      const targetList = state.card.closest(".sequence-entries-list");
      if (!targetList) {
        window.location.reload();
        return;
      }
      try {
        if (targetList !== state.sourceList) {
          const targetOrder = Array.from(targetList.querySelectorAll(".sequence-entry-card")).indexOf(state.card) + 1;
          await post("/admin/diwali/sequence/move-entry", {
            entryId: state.card.dataset.entryId,
            targetSequenceId: Number(targetList.dataset.seqId),
            targetOrder
          });
        } else {
          await saveListOrder(targetList);
        }
        syncCardAndTableLists();
        state.card.classList.add("is-drop-saved");
        window.setTimeout(() => state.card.classList.remove("is-drop-saved"), 650);
      } catch (error) {
        failed("The new order was not saved", error);
        window.location.reload();
      }
    }

    document.addEventListener("pointerup", finishDrag);
    document.addEventListener("pointercancel", (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const state = drag;
      drag = null;
      if (autoScrollFrame !== null) window.cancelAnimationFrame(autoScrollFrame);
      autoScrollFrame = null;
      state.card.classList.remove("is-dragging");
      state.sourceList.insertBefore(
        state.card,
        state.originalNextSibling && state.originalNextSibling.parentElement === state.sourceList ? state.originalNextSibling : null
      );
      board.querySelectorAll(".sequence-entries-list").forEach(renumber);
    });
  }

  // ---------- One handler for the page's buttons and fields ----------
  root.addEventListener("click", (e) => {
    const el = e.target.closest ? e.target.closest("[data-diwali-seq-action]") : null;
    if (!el || el.disabled) return;
    const id = Number(el.getAttribute("data-id"));
    const entry = Number(el.getAttribute("data-entry"));
    switch (el.getAttribute("data-diwali-seq-action")) {
      case "create-manual":
        createManualDiwaliSequence();
        break;
      case "finalize":
        finalizeSeq(id, el.getAttribute("data-number"));
        break;
      case "unfinalize":
        unfinalizeSeq(id, el.getAttribute("data-number"));
        break;
      case "save-musicians":
        saveSequenceMusicians(id, el);
        break;
      case "add-manual":
        addBhajansToManualSequence(id);
        break;
      case "remove-manual":
        removeBhajanFromManualSequence(id, entry);
        break;
      case "move-up":
        moveItemOrder(id, entry, -1, el);
        break;
      case "move-down":
        moveItemOrder(id, entry, 1, el);
        break;
      case "view":
        setDiwaliSequenceView(el.getAttribute("data-sequence-view-button"));
        break;
      default:
        break;
    }
  });

  root.addEventListener("change", (e) => {
    const el = e.target;
    const id = Number(el.getAttribute("data-id"));
    if (el.matches(".sequence-date-input[data-setting='date']")) onDateChanged(id, el.value);
    else if (el.matches(".sequence-date-input[data-setting='period']")) onSessionPeriodChanged(id, el.value);
    else if (el.matches("[data-move-entry]")) moveEntryToSeq(Number(el.getAttribute("data-move-entry")), el.value, el);
  });

  initDiwaliSequenceView();
  initDiwaliSequenceDragDrop();
})();
