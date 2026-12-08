const { Sequelize, Op } = require("sequelize");
const diwaliService = require("../services/diwaliService");
const diwaliExportService = require("../services/diwaliExportService");
const diwaliImportService = require("../services/diwaliImportService");
const activityService = require("../services/activityService");
const {
  DiwaliParticipant,
  DiwaliParticipantBhajan
} = require("../models/diwaliModels");
const BhajanSubmission = require("../models/BhajanSubmission");
const { getMasterCatalog } = require("../services/catalogCache");
const Singer = require("../models/Singer");

// Pitch-shift calculation matching the Thursday Session's form (shared with the Excel import).
const { femaleFallbackShruti, calculateScaleForGender } = require("../services/diwaliScale");
const { serverFailed } = require("../services/errorResponse");

// The Diwali year a page shows: the one in the address, else the one last opened in this
// browser session, else the active year. Only for showing pages: see resolveEventForWrite.
async function resolveSelectedEvent(req) {
  let event = null;
  const requestedId = Number(req.query?.eventId);
  if (Number.isSafeInteger(requestedId) && requestedId > 0) {
    event = await diwaliService.getEventById(requestedId);
  }
  const requestedYear = req.query?.year || req.body?.year || req.session?.diwaliYear;
  if (!event && requestedYear) {
    const all = await diwaliService.getAllEvents();
    event = all.find((e) => e.year === parseInt(requestedYear, 10));
  }
  if (!event) {
    event = await diwaliService.getOrCreateDefaultEvent();
  }
  if (event && req.session) {
    req.session.diwaliYear = event.year;
  }
  return event;
}

// The Diwali year a change applies to must come with the request (eventId, or year). The year
// remembered in the session belongs to whichever tab was opened last, so a tab still showing
// 2025 could otherwise change 2026.
async function resolveEventForWrite(req) {
  const rawId = req.body?.eventId ?? req.body?.event_id ?? req.query?.eventId;
  const rawYear = req.body?.year ?? req.query?.year;
  let event = null;
  if (rawId !== undefined && rawId !== null && String(rawId).trim() !== "") {
    const id = Number(rawId);
    if (Number.isSafeInteger(id) && id > 0) event = await diwaliService.getEventById(id);
  } else if (rawYear !== undefined && rawYear !== null && String(rawYear).trim() !== "") {
    const year = parseInt(rawYear, 10);
    event = (await diwaliService.getAllEvents()).find((e) => e.year === year) || null;
  }
  if (!event) {
    const err = new Error(
      "This page did not say which Diwali year to change, so nothing was saved. Please reload the page and try again."
    );
    err.statusCode = 400;
    throw err;
  }
  return event;
}

// 1. Dashboard
exports.dashboard = async (req, res) => {
  try {
    const selectedEvent = await resolveSelectedEvent(req);
    const [allEvents, stats, gentsBhajans, ladiesBhajans, sequences, participants] = await Promise.all([
      diwaliService.getAllEvents(),
      diwaliService.getStats(selectedEvent.id),
      diwaliService.getFlatBhajanRows(selectedEvent.id, { gender: "Gents" }),
      diwaliService.getFlatBhajanRows(selectedEvent.id, { gender: "Ladies" }),
      diwaliService.getFullSequences(selectedEvent.id),
      diwaliService.getParticipantsAndBhajans(selectedEvent.id)
    ]);

    const allBhajans = [...gentsBhajans, ...ladiesBhajans];
    const deities = [...new Set(allBhajans.map((b) => b.deity).filter(Boolean))].sort();
    const scales = [...new Set(allBhajans.map((b) => b.scale).filter(Boolean))].sort();

    res.render("diwali/dashboard", {
      pageTitle: `Diwali Bhajans — ${selectedEvent.name}`,
      page: "diwali",
      selectedEvent,
      allEvents,
      stats,
      gentsBhajans,
      ladiesBhajans,
      sequences,
      participants,
      deities,
      scales,
      successMsg: req.query.success || null,
      errorMsg: req.query.error || null
    });
  } catch (error) {
    console.error("Error in diwaliController.dashboard:", error);
    serverFailed(req, res, error, "load the Diwali dashboard");
  }
};

// 2. Entry Form View
exports.showEntryForm = async (req, res) => {
  try {
    const selectedEvent = await resolveSelectedEvent(req);
    const allEvents = await diwaliService.getAllEvents();

    res.render("diwali/entry", {
      pageTitle: `Diwali Entry — ${selectedEvent.name}`,
      page: "diwali",
      selectedEvent,
      allEvents,
      errorMsg: null,
      formData: null
    });
  } catch (error) {
    console.error("Error in diwaliController.showEntryForm:", error);
    serverFailed(req, res, error, "load the Diwali entry form");
  }
};

// 3. Create Participant & Bhajans
exports.createParticipant = async (req, res) => {
  try {
    const selectedEvent = await resolveEventForWrite(req);
    let { lead_name, partner_name, gender, remarks, bhajans } = req.body;

    if (typeof bhajans === "string") {
      try {
        bhajans = JSON.parse(bhajans);
      } catch (_) {
        bhajans = [];
      }
    }

    if (!Array.isArray(bhajans) && req.body["bhajan_title"] !== undefined) {
      const rawTitles = req.body.bhajan_title;
      const titles = Array.isArray(rawTitles) ? rawTitles : [rawTitles];
      const masterIds = Array.isArray(req.body.master_bhajan_id)
        ? req.body.master_bhajan_id
        : [req.body.master_bhajan_id];
      const scales = Array.isArray(req.body.scale) ? req.body.scale : [req.body.scale];
      const tablas = Array.isArray(req.body.tabla) ? req.body.tabla : [req.body.tabla];
      const shrutis = Array.isArray(req.body.shruti) ? req.body.shruti : [req.body.shruti];
      const deities = Array.isArray(req.body.deity) ? req.body.deity : [req.body.deity];
      const bhajanRemarks = Array.isArray(req.body.bhajan_remarks)
        ? req.body.bhajan_remarks
        : [req.body.bhajan_remarks];

      bhajans = titles.map((title, idx) => ({
        bhajan_title: (title || "").trim(),
        master_bhajan_id: (masterIds && masterIds[idx]) || null,
        scale: (scales && scales[idx]) || "",
        tabla: (tablas && tablas[idx]) || "",
        shruti: (shrutis && shrutis[idx]) || (scales && scales[idx]) || "",
        deity: (deities && deities[idx]) || "",
        remarks: (bhajanRemarks && bhajanRemarks[idx]) || ""
      }));
    }
    if (!Array.isArray(bhajans)) {
      bhajans = [];
    }

    const participant = await diwaliService.createParticipantWithBhajans({
      event_id: selectedEvent.id,
      lead_name,
      partner_name,
      gender,
      remarks,
      bhajans
    });

    await activityService.log(
      req.session.admin,
      "DIWALI_PARTICIPANT_CREATED",
      `Added participant '${lead_name}' & '${partner_name}' (${gender}) with ${bhajans.length} bhajans for ${selectedEvent.name}.`
    );

    if (req.xhr || req.headers.accept?.includes("application/json")) {
      return res.json({ success: true, participant });
    }

    res.redirect(`/admin/diwali?year=${selectedEvent.year}&success=Participant+saved+successfully`);
  } catch (error) {
    console.error("Error creating Diwali participant:", error);
    if (req.xhr || req.headers.accept?.includes("application/json")) {
      return res.status(400).json({ success: false, error: error.message });
    }
    let selectedEvent = null;
    let allEvents = [];
    try {
      selectedEvent = await resolveSelectedEvent(req);
      allEvents = await diwaliService.getAllEvents();
    } catch (_) {}
    if (!selectedEvent) {
      selectedEvent = { year: new Date().getFullYear(), name: `Diwali ${new Date().getFullYear()}` };
    }
    res.render("diwali/entry", {
      pageTitle: `Diwali Entry — ${selectedEvent.name}`,
      page: "diwali",
      selectedEvent,
      allEvents,
      errorMsg: error.message,
      formData: req.body
    });
  }
};

// 4. Get Participant Details for Edit
exports.getParticipantJson = async (req, res) => {
  try {
    const selectedEvent = await resolveSelectedEvent(req);
    const participant = await diwaliService.getParticipantById(req.params.id, selectedEvent.id);
    if (!participant) {
      return res.status(404).json({ success: false, error: "Participant not found" });
    }

    // Give each bhajan editor a complete event-scoped list of reusable pairs.
    const availablePairs = await DiwaliParticipant.findAll({
      where: { event_id: selectedEvent.id },
      attributes: ["id", "lead_name", "partner_name", "gender"],
      order: [["gender", "ASC"], ["lead_name", "ASC"], ["partner_name", "ASC"]]
    });
    res.json({ success: true, participant, availablePairs });
  } catch (error) {
    console.error("Error loading Diwali pair editor:", error);
    res.status(500).json({ success: false, error: "Failed to load participant." });
  }
};

// 5. Update Participant
exports.updateParticipant = async (req, res) => {
  try {
    let { lead_name, partner_name, gender, remarks, bhajans } = req.body;
    if (typeof bhajans === "string") {
      try {
        bhajans = JSON.parse(bhajans);
      } catch (_) {
        bhajans = [];
      }
    }

    const selectedEvent = await resolveEventForWrite(req);
    const updated = await diwaliService.updateParticipantWithBhajans(req.params.id, {
      lead_name,
      partner_name,
      gender,
      remarks,
      bhajans
    }, selectedEvent.id);

    await activityService.log(
      req.session.admin,
      "DIWALI_PARTICIPANT_EDITED",
      `Updated participant '${lead_name}' & '${partner_name}' (ID: ${req.params.id}).`
    );

    res.json({ success: true, participant: updated });
  } catch (error) {
    console.error("Error updating participant:", error);
    res.status(400).json({ success: false, error: error.message });
  }
};

// 6. Delete Participant
exports.deleteParticipant = async (req, res) => {
  let event = null;
  try {
    event = await resolveEventForWrite(req);
    const participant = await diwaliService.getParticipantById(req.params.id, event.id);
    const desc = participant
      ? `'${participant.lead_name}' & '${participant.partner_name}'`
      : `ID ${req.params.id}`;

    await diwaliService.deleteParticipant(req.params.id, event.id);

    await activityService.log(
      req.session.admin,
      "DIWALI_PARTICIPANT_DELETED",
      `Deleted participant ${desc}.`
    );

    if (req.xhr || req.headers.accept?.includes("application/json")) {
      return res.json({ success: true });
    }
    res.redirect(`/admin/diwali?year=${event.year}&success=Participant+deleted+successfully`);
  } catch (error) {
    console.error("Error deleting participant:", error);
    if (req.xhr || req.headers.accept?.includes("application/json")) {
      return res.status(400).json({ success: false, error: error.message });
    }
    const yearParam = event ? `year=${event.year}&` : "";
    res.redirect(`/admin/diwali?${yearParam}error=${encodeURIComponent(error.message)}`);
  }
};

// 7. Delete Bhajan
exports.deleteBhajan = async (req, res) => {
  try {
    await diwaliService.deleteBhajan(req.params.id, (await resolveEventForWrite(req)).id);
    await activityService.log(
      req.session.admin,
      "DIWALI_BHAJAN_REMOVED",
      `Removed bhajan ID ${req.params.id}.`
    );
    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// 8. Create Diwali Event / Year
exports.createEvent = async (req, res) => {
  try {
    const { year, name, status } = req.body;
    const newEvent = await diwaliService.createEvent({ year, name, status });

    await activityService.log(
      req.session.admin,
      "DIWALI_EVENT_CREATED",
      `Created new Diwali event '${newEvent.name}' (${newEvent.year}).`
    );

    if (req.session) req.session.diwaliYear = newEvent.year;
    res.redirect(`/admin/diwali?year=${newEvent.year}&success=Event+created+successfully`);
  } catch (error) {
    console.error("Error creating Diwali event:", error);
    res.redirect(`/admin/diwali?error=${encodeURIComponent(error.message)}`);
  }
};

// 9. Show Import Page
exports.showImport = async (req, res) => {
  try {
    const selectedEvent = await resolveSelectedEvent(req);
    const allEvents = await diwaliService.getAllEvents();

    res.render("diwali/import", {
      pageTitle: `Import Diwali Excel — ${selectedEvent.name}`,
      page: "diwali",
      selectedEvent,
      allEvents
    });
  } catch (error) {
    serverFailed(req, res, error, "load the import page");
  }
};

// 10. Preview Import (via Excel file upload)
exports.previewImport = async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res
        .status(400)
        .json({ success: false, error: "Please select an Excel file (.xlsx or .xls) to upload." });
    }

    const previewData = await diwaliImportService.parseExcelBuffer(req.file.buffer);
    // What this year already has is marked, so the admin sees what the import will add (audit P6.14).
    let eventId = null;
    try {
      eventId = (await resolveEventForWrite(req)).id;
    } catch {
      eventId = null;
    }
    await diwaliImportService.markExisting(previewData, eventId);
    res.json({ success: true, ...previewData });
  } catch (error) {
    console.error("Error parsing Excel import:", error);
    res.status(400).json({ success: false, error: "Failed to parse Excel file: " + error.message });
  }
};

// 11. Confirm Import
exports.confirmImport = async (req, res) => {
  try {
    const selectedEvent = await resolveEventForWrite(req);
    const { participants } = req.body;

    const result = await diwaliImportService.commitImport(selectedEvent.id, participants);

    await activityService.log(
      req.session.admin,
      "DIWALI_EXCEL_IMPORTED",
      `Imported ${result.createdParticipantsCount} pairs and ${result.createdBhajansCount} bhajans into ${selectedEvent.name}` +
        (result.skippedBhajansCount ? ` (${result.skippedBhajansCount} already there).` : ".")
    );

    res.json({ success: true, ...result });
  } catch (error) {
    console.error("Error committing import:", error);
    res.status(400).json({ success: false, error: error.message });
  }
};

// 12. Export Yearly Data
exports.exportYearly = async (req, res) => {
  try {
    const selectedEvent = await resolveSelectedEvent(req);
    const format = req.query.format || "excel";
    const category = req.query.category || "Both";

    await activityService.log(
      req.session.admin,
      "DIWALI_YEARLY_EXPORT",
      `Exported yearly Diwali data for ${selectedEvent.name} as ${format.toUpperCase()} (${category}).`
    );

    if (format === "pdf") {
      const pdfBuffer = await diwaliExportService.generateYearlyPdf(selectedEvent, { category });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="Diwali_Bhajans_${selectedEvent.year}.pdf"`
      );
      return res.send(pdfBuffer);
    } else {
      const excelBuffer = await diwaliExportService.generateYearlyExcel(selectedEvent, {
        category
      });
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="Diwali_Bhajans_${selectedEvent.year}.xlsx"`
      );
      return res.send(excelBuffer);
    }
  } catch (error) {
    console.error("Error exporting yearly data:", error);
    serverFailed(req, res, error, "export the year's data");
  }
};

// 13. Make Sequence
exports.makeSequence = async (req, res) => {
  try {
    const selectedEvent = await resolveEventForWrite(req);
    const { numSequences, categories } = req.body;

    const result = await diwaliService.generateFairSequences(selectedEvent.id, numSequences, {
      categories: categories || ["Gents", "Ladies"]
    });

    await activityService.log(
      req.session.admin,
      "DIWALI_SEQUENCE_GENERATED",
      `Generated ${numSequences} fair sequences for ${selectedEvent.name}. Total bhajans: ${result.fairnessSummary.totalBhajans}.`
    );

    res.json({ success: true, ...result });
  } catch (error) {
    console.error("Error generating sequences:", error);
    res.status(400).json({ success: false, error: error.message });
  }
};

// Delete one sequence belonging to the currently selected Diwali event.
exports.deleteSequence = async (req, res) => {
  try {
    const selectedEvent = await resolveEventForWrite(req);
    const result = await diwaliService.deleteSequence(selectedEvent.id, req.params.id);

    await activityService.log(
      req.session.admin,
      "DIWALI_SEQUENCE_DELETED",
      `Deleted ${result.sequenceType === "Manual" ? "manual" : "automatically generated"} sequence ${result.sequenceNumber} for ${selectedEvent.name}.`
    );

    res.json({ success: true, ...result });
  } catch (error) {
    console.error("Error deleting Diwali sequence:", error);
    res.status(400).json({ success: false, error: error.message });
  }
};

// 14. Sequence Editor View
exports.showSequenceEditor = async (req, res) => {
  try {
    const selectedEvent = await resolveSelectedEvent(req);
    const [allEvents, sequences, musicians, manualPool] = await Promise.all([
      diwaliService.getAllEvents(),
      diwaliService.getFullSequences(selectedEvent.id),
      Singer.findAll({ attributes: ["name"], order: [["name", "ASC"]], raw: true }),
      diwaliService.getManualSequencePool(selectedEvent.id)
    ]);

    res.render("diwali/sequence-editor", {
      pageTitle: `Sequence Editor — ${selectedEvent.name}`,
      page: "diwali",
      selectedEvent,
      allEvents,
      sequences,
      musicians,
      manualPool
    });
  } catch (error) {
    console.error("Error loading sequence editor:", error);
    serverFailed(req, res, error, "load the sequence editor");
  }
};

// Create a separate, manually curated Diwali sequence.
exports.createManualSequence = async (req, res) => {
  try {
    const selectedEvent = await resolveEventForWrite(req);
    const sequence = await diwaliService.createManualSequence(selectedEvent.id);
    await activityService.log(
      req.session.admin,
      "DIWALI_MANUAL_SEQUENCE_CREATED",
      `Created manual sequence ${sequence.sequence_number} for ${selectedEvent.name}.`
    );
    res.json({ success: true, sequence });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// Add selected entries from this Diwali event's unassigned manual pool.
exports.addManualBhajans = async (req, res) => {
  try {
    const { sequenceId, participantBhajanIds } = req.body;
    const ids = Array.isArray(participantBhajanIds) ? participantBhajanIds : [];
    if (!ids.length) throw new Error("Select at least one bhajan from the pool.");

    const added = await diwaliService.addBhajansToManualSequence(sequenceId, ids, (await resolveEventForWrite(req)).id);
    await activityService.log(
      req.session.admin,
      "DIWALI_MANUAL_SEQUENCE_EDITED",
      `Added ${added} bhajan(s) to manual sequence ${sequenceId}.`
    );
    res.json({ success: true, added });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

exports.removeManualBhajan = async (req, res) => {
  try {
    await diwaliService.removeBhajanFromManualSequence(
      req.body.sequenceId,
      req.body.entryId,
      (await resolveEventForWrite(req)).id
    );
    await activityService.log(
      req.session.admin,
      "DIWALI_MANUAL_SEQUENCE_EDITED",
      `Removed entry ${req.body.entryId} from manual sequence ${req.body.sequenceId}.`
    );
    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// 15. Save Sequence Order / Move
exports.saveSequenceOrder = async (req, res) => {
  try {
    const { sequenceId, orderedEntryIds } = req.body;
    await diwaliService.updateSequenceEntriesOrder(sequenceId, orderedEntryIds, (await resolveEventForWrite(req)).id);

    await activityService.log(
      req.session.admin,
      "DIWALI_SEQUENCE_EDITED",
      `Reordered sequence ${sequenceId}.`
    );

    res.json({ success: true });
  } catch (error) {
    console.error("Error saving sequence order:", error);
    res.status(400).json({ success: false, error: error.message });
  }
};

// 16. Move Bhajan between sequences
exports.moveSequenceEntry = async (req, res) => {
  try {
    const { entryId, targetSequenceId, targetOrder } = req.body;
    await diwaliService.moveEntryToAnotherSequence(entryId, targetSequenceId, targetOrder, (await resolveEventForWrite(req)).id);

    await activityService.log(
      req.session.admin,
      "DIWALI_SEQUENCE_EDITED",
      `Moved sequence entry ${entryId} to sequence ${targetSequenceId}.`
    );

    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// 17. Assign Sequence Date
exports.assignDate = async (req, res) => {
  try {
    const { sequenceId, assignedDate } = req.body;
    const seq = await diwaliService.assignSequenceDate(sequenceId, assignedDate, (await resolveEventForWrite(req)).id);
    res.json({ success: true, sequence: seq });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// Assign morning or evening period for one Diwali sequence.
exports.assignSequencePeriod = async (req, res) => {
  try {
    const { sequenceId, sessionPeriod } = req.body;
    const sequence = await diwaliService.assignSequencePeriod(
      sequenceId,
      sessionPeriod,
      (await resolveEventForWrite(req)).id
    );
    res.json({ success: true, sequence });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// Assign harmonium and tabla players for one Diwali session.
exports.assignMusicians = async (req, res) => {
  try {
    const { sequenceId, harmoniumPlayer, tablaPlayer } = req.body;
    const sequence = await diwaliService.assignSequenceMusicians(
      sequenceId,
      harmoniumPlayer,
      tablaPlayer,
      (await resolveEventForWrite(req)).id
    );

    await activityService.log(
      req.session.admin,
      "DIWALI_SEQUENCE_MUSICIANS_ASSIGNED",
      `Assigned harmonium: ${sequence.harmonium_player}; tabla: ${sequence.tabla_player} to sequence ${sequence.sequence_number}.`
    );

    res.json({ success: true, sequence });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// 18. Finalize Sequence
exports.finalizeSequence = async (req, res) => {
  try {
    const seq = await diwaliService.finalizeSequence(req.params.id, (await resolveEventForWrite(req)).id);
    await activityService.log(
      req.session.admin,
      "DIWALI_SEQUENCE_FINALIZED",
      `Finalized sequence ${seq.sequence_number}.`
    );
    res.json({ success: true, sequence: seq });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// A finalized sequence is read-only; this makes it editable again.
exports.unfinalizeSequence = async (req, res) => {
  try {
    const seq = await diwaliService.unfinalizeSequence(req.params.id, (await resolveEventForWrite(req)).id);
    await activityService.log(
      req.session.admin,
      "DIWALI_SEQUENCE_UNFINALIZED",
      `Unfinalized sequence ${seq.sequence_number} so it can be edited again.`
    );
    res.json({ success: true, sequence: seq });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// 19. Export Sequences
exports.exportSequence = async (req, res) => {
  try {
    const selectedEvent = await resolveSelectedEvent(req);
    const format = req.query.format || "excel";
    const sequenceId = req.query.sequenceId ? parseInt(req.query.sequenceId, 10) : null;
    const category = req.query.category || "Both";

    await activityService.log(
      req.session.admin,
      "DIWALI_SEQUENCE_EXPORT",
      `Exported sequences for ${selectedEvent.name} as ${format.toUpperCase()} (Scope: ${sequenceId ? `Seq ${sequenceId}` : "All"}).`
    );

    const filename = sequenceId
      ? `Diwali_${selectedEvent.year}_Sequence_${sequenceId}`
      : `Diwali_${selectedEvent.year}_All_Sequences`;

    if (format === "pdf") {
      const pdfBuffer = await diwaliExportService.generateSequencePdf(selectedEvent, {
        sequenceId,
        category
      });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}.pdf"`);
      return res.send(pdfBuffer);
    } else {
      const excelBuffer = await diwaliExportService.generateSequenceExcel(selectedEvent, {
        sequenceId,
        category
      });
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader("Content-Disposition", `attachment; filename="${filename}.xlsx"`);
      return res.send(excelBuffer);
    }
  } catch (error) {
    console.error("Error exporting sequence:", error);
    serverFailed(req, res, error, "export the sequence");
  }
};

// 20. Search Master Bhajans (Autocomplete API) — In-memory catalog + batched historical scale lookup
exports.searchMasterBhajans = async (req, res) => {
  try {
    const q = (req.query.q || "").trim();
    const gender = (req.query.gender || "Gents").trim();
    if (!q || q.length < 2) {
      return res.json([]);
    }

    const catalog = await getMasterCatalog();
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);

    const bhajans = [];
    for (const row of catalog.lightRows) {
      const lowerTitle = row.title.toLowerCase();
      if (tokens.every((tok) => lowerTitle.includes(tok))) {
        bhajans.push(row);
        if (bhajans.length >= 15) break;
      }
    }

    const missingScaleItems = [];
    const precomputedScales = new Map();

    for (const b of bhajans) {
      const scale = calculateScaleForGender(b, gender);
      if (scale) {
        precomputedScales.set(b.id, scale);
      } else {
        missingScaleItems.push(b);
      }
    }

    if (missingScaleItems.length > 0) {
      const targetGender = gender === "Ladies" || gender === "Female" ? "Female" : "Male";
      const diwaliGender = gender === "Ladies" || gender === "Female" ? "Ladies" : "Gents";
      const lookupTitlesSet = new Set();
      missingScaleItems.forEach((b) => {
        lookupTitlesSet.add(b.title.toLowerCase());
        const cleanTitle = b.title.replace(/\s*\(\d+\)$/, "").trim().toLowerCase();
        if (cleanTitle) lookupTitlesSet.add(cleanTitle);
      });
      const lookupTitles = Array.from(lookupTitlesSet);

      const [prevSubs, diwaliSubs] = await Promise.all([
        BhajanSubmission.findAll({
          where: {
            [Op.and]: [
              {
                // By catalogue id as well, so sessions from before a title correction count.
                [Op.or]: [
                  Sequelize.where(Sequelize.fn("LOWER", Sequelize.col("title")), {
                    [Op.in]: lookupTitles
                  }),
                  { master_id: { [Op.in]: missingScaleItems.map((b) => b.id) } }
                ]
              },
              {
                scale: {
                  [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: "" }, { [Op.ne]: "Not specified" }]
                }
              },
              { [Op.or]: [{ gender: targetGender }, { gender }] }
            ]
          },
          order: [["created_at", "DESC"]],
          attributes: ["title", "scale", "master_id"],
          raw: true
        }),
        DiwaliParticipantBhajan.findAll({
          where: {
            [Op.and]: [
              Sequelize.where(Sequelize.fn("LOWER", Sequelize.col("bhajan_title")), {
                [Op.in]: lookupTitles
              }),
              { scale: { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: "" }] } }
            ]
          },
          include: [
            {
              model: DiwaliParticipant,
              as: "participant",
              where: { gender: diwaliGender },
              attributes: []
            }
          ],
          order: [["created_at", "DESC"]],
          attributes: ["bhajan_title", "scale"],
          raw: true
        })
      ]);

      const subScaleByLower = new Map();
      const subScaleByMaster = new Map();
      prevSubs.forEach((p) => {
        const k = String(p.title || "").trim().toLowerCase();
        if (k && p.scale && !subScaleByLower.has(k)) {
          subScaleByLower.set(k, p.scale.trim());
        }
        const masterId = Number(p.master_id);
        if (masterId && p.scale && !subScaleByMaster.has(masterId)) {
          subScaleByMaster.set(masterId, p.scale.trim());
        }
      });

      const diwaliScaleByLower = new Map();
      diwaliSubs.forEach((p) => {
        const k = String(p.bhajan_title || "").trim().toLowerCase();
        if (k && p.scale && !diwaliScaleByLower.has(k)) {
          diwaliScaleByLower.set(k, p.scale.trim());
        }
      });

      missingScaleItems.forEach((b) => {
        const t1 = b.title.toLowerCase();
        const t2 = b.title.replace(/\s*\(\d+\)$/, "").trim().toLowerCase();
        const resolved =
          subScaleByMaster.get(Number(b.id)) ||
          subScaleByLower.get(t1) ||
          subScaleByLower.get(t2) ||
          diwaliScaleByLower.get(t1) ||
          diwaliScaleByLower.get(t2) ||
          "";
        precomputedScales.set(b.id, resolved);
      });
    }

    const results = bhajans.map((b) => ({
      id: b.id,
      title: b.title,
      deity: b.deity || "",
      tempo: b.tempo || "",
      shruti: b.shruti || "",
      shruti_female: b.shruti_female || "",
      genderScale: precomputedScales.get(b.id) || ""
    }));

    res.json(results);
  } catch (error) {
    console.error(`[Req ${req.id || ""}] diwali searchMasterBhajans error:`, error);
    res.status(500).json({ error: "Failed to search bhajans." });
  }
};

exports.calculateScaleForGender = calculateScaleForGender;
exports.femaleFallbackShruti = femaleFallbackShruti;
