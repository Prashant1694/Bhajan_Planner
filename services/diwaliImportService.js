const ExcelJS = require("exceljs");
const sequelize = require("../config/database");
const {
  DiwaliParticipant,
  DiwaliParticipantBhajan,
  MasterBhajan
} = require("../models/diwaliModels");
const { calculateScaleForGender } = require("./diwaliScale");

/**
 * Normalizes header keys
 */
function normalizeHeader(h) {
  return String(h || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]/g, "");
}

/**
 * Maps raw sheet headers to standard fields. Common spellings are understood (audit P6.13: column names had to
 * match exactly), and a Gender column, when there is one, says each row's gender.
 */
const HEADER_SYNONYMS = {
  sr: ["sr", "srno", "sno", "no", "serial", "serialno", "sl", "slno", "number"],
  partner_name: ["partner", "partnername", "colead", "secondlead", "partnersinger", "cosinger", "singer2", "secondsinger"],
  lead_name: ["lead", "leadsinger", "leadname", "name", "singer", "singername", "singer1", "mainsinger", "leadsingername", "firstsinger"],
  bhajan_title: ["bhajan", "bhajantitle", "title", "song", "bhajanname", "songtitle", "songname", "bhajans"],
  scale: ["scale", "key", "pitch"],
  tabla: ["tabla", "taal", "tala", "rhythm"],
  shruti: ["shruti", "sruti", "shruthi", "sruthi"],
  deity: ["deity", "god", "deities"],
  gender: ["gender", "sex", "gentsladies", "ladiesgents", "malefemale"]
};

function detectColumns(headers) {
  const map = {
    sr: -1,
    lead_name: -1,
    partner_name: -1,
    bhajan_title: -1,
    scale: -1,
    tabla: -1,
    shruti: -1,
    deity: -1,
    remarks: -1,
    gender: -1
  };

  headers.forEach((h, idx) => {
    const nh = normalizeHeader(h);
    if (!nh) return;
    let field = Object.keys(HEADER_SYNONYMS).find((name) => HEADER_SYNONYMS[name].includes(nh));
    if (!field) {
      if (nh.includes("partner") || nh.includes("colead")) field = "partner_name";
      else if (nh.includes("lead")) field = "lead_name";
      else if (nh.includes("bhajan") || nh.includes("song")) field = "bhajan_title";
      else if (nh.includes("remark") || nh.includes("comment") || nh.includes("note")) field = "remarks";
      else if (nh.includes("gender")) field = "gender";
    }
    if (field && map[field] === -1) map[field] = idx;
  });

  return map;
}

// A row's gender from a Gender column ("Gents", "Male", "Ladies", "F" ...), or null when it says nothing usable.
function genderFromCell(value) {
  const v = String(value || "").trim().toLowerCase();
  if (!v) return null;
  if (["gents", "gent", "male", "m", "men", "man", "boys"].includes(v)) return "Gents";
  if (["ladies", "lady", "female", "f", "women", "woman", "girls"].includes(v)) return "Ladies";
  return null;
}

// A cell's text. Rich text was read as "[object Object]" (audit P6.13); hyperlinks and formulas give their text.
function cellText(cell) {
  if (cell === null || cell === undefined) return "";
  if (cell instanceof Date) return cell.toISOString().slice(0, 10);
  if (typeof cell === "object") {
    if (Array.isArray(cell.richText)) return cell.richText.map((part) => (part && part.text) || "").join("").trim();
    if (cell.text !== undefined) return cellText(cell.text);
    if (cell.result !== undefined) return cellText(cell.result);
    return "";
  }
  return String(cell).trim();
}

/**
 * Validates file upload by size and magic bytes (ZIP/XLSX: PK\x03\x04 or legacy OLE: \xD0\xCF\x11\xE0)
 */
function validateUploadBuffer(buffer) {
  if (!buffer || !Buffer.isBuffer(buffer)) {
    throw new Error("Invalid or empty file uploaded.");
  }
  // Max size: 5 MB
  const MAX_SIZE = 5 * 1024 * 1024;
  if (buffer.length > MAX_SIZE) {
    throw new Error("File exceeds maximum allowed size of 5MB.");
  }
  // Magic bytes check for ZIP (XLSX)
  const isZip =
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04;

  if (!isZip) {
    throw new Error("Invalid file format. Please upload a genuine Excel workbook (.xlsx).");
  }
  // A small file can unpack to gigabytes (a "zip bomb"). The sizes the zip declares are checked first,
  // then every entry is really unpacked with a hard ceiling (declared sizes can lie), all before the
  // workbook is opened (audit P2.17).
  const { entries, total } = zipDirectoryTotals(buffer);
  if (entries > MAX_ZIP_ENTRIES || total > MAX_UNPACKED_BYTES || zipUnpackedBytes(buffer, MAX_UNPACKED_BYTES) > MAX_UNPACKED_BYTES) {
    throw new Error("This workbook unpacks to more than 60 MB, which no Diwali sheet needs. Please upload the sheet itself.");
  }
}

const MAX_ZIP_ENTRIES = 2000;
const MAX_UNPACKED_BYTES = 60 * 1024 * 1024;
const zipInvalid = () => new Error("Invalid file format. Please upload a genuine Excel workbook (.xlsx).");

function zipDirectory(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw zipInvalid();
  const entries = buffer.readUInt16LE(eocd + 10);
  const dirSize = buffer.readUInt32LE(eocd + 12);
  const dirOffset = buffer.readUInt32LE(eocd + 16);
  if (entries === 0xffff || dirOffset === 0xffffffff || dirOffset + dirSize > buffer.length) {
    throw zipInvalid(); // ZIP64 or a broken directory: no Excel sheet of ours is either
  }
  return { entries, dirOffset };
}

// What the entries really unpack to (stops counting just past `limit`).
function zipUnpackedBytes(buffer, limit) {
  const zlib = require("zlib");
  const { entries, dirOffset } = zipDirectory(buffer);
  let pos = dirOffset;
  let total = 0;
  for (let n = 0; n < entries; n++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) throw zipInvalid();
    const method = buffer.readUInt16LE(pos + 10);
    const packed = buffer.readUInt32LE(pos + 20);
    const local = buffer.readUInt32LE(pos + 42);
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) throw zipInvalid();
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(start, Math.min(buffer.length, start + packed));
    if (method === 0) {
      total += data.length;
    } else if (method === 8) {
      try {
        total += zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, limit - total + 1) }).length;
      } catch (err) {
        if (err && (err.code === "ERR_BUFFER_TOO_LARGE" || err instanceof RangeError)) return limit + 1;
        throw zipInvalid();
      }
    } else {
      throw zipInvalid();
    }
    if (total > limit) return total;
    pos += 46 + buffer.readUInt16LE(pos + 28) + buffer.readUInt16LE(pos + 30) + buffer.readUInt16LE(pos + 32);
  }
  return total;
}

// Entries and their total unpacked size, as the zip's central directory declares them.
function zipDirectoryTotals(buffer) {
  const invalid = zipInvalid;
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw invalid();
  const entries = buffer.readUInt16LE(eocd + 10);
  const dirSize = buffer.readUInt32LE(eocd + 12);
  const dirOffset = buffer.readUInt32LE(eocd + 16);
  if (entries === 0xffff || dirOffset === 0xffffffff || dirOffset + dirSize > buffer.length) {
    throw invalid(); // ZIP64 or a broken directory: no Excel sheet of ours is either
  }
  let pos = dirOffset;
  let total = 0;
  for (let n = 0; n < entries; n++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) throw invalid();
    const unpacked = buffer.readUInt32LE(pos + 24);
    if (unpacked === 0xffffffff) return { entries, total: Infinity };
    total += unpacked;
    pos += 46 + buffer.readUInt16LE(pos + 28) + buffer.readUInt16LE(pos + 30) + buffer.readUInt16LE(pos + 32);
  }
  return { entries, total };
}

/**
 * Parses Excel buffer into preview data using ExcelJS
 */
async function parseExcelBuffer(buffer) {
  validateUploadBuffer(buffer);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);

  const allMasterBhajans = await MasterBhajan.findAll({
    attributes: ["id", "title", "deity", "shruti", "shruti_female"]
  });

  const masterLookup = new Map();
  allMasterBhajans.forEach((m) => {
    masterLookup.set((m.title || "").toLowerCase().trim(), m);
  });

  const parsedParticipants = [];
  let totalRows = 0;
  let missingLeadCount = 0;
  let missingPartnerCount = 0;
  let missingBhajanCount = 0;
  let invalidRowCount = 0;
  const seenBhajanKeys = new Set();
  let duplicateBhajansCount = 0;

  for (const worksheet of workbook.worksheets) {
    const sheetName = worksheet.name || "";
    const rawRows = [];

    worksheet.eachRow({ includeEmpty: false }, (row) => {
      const rowVals = Array.isArray(row.values) ? row.values.slice(1) : [];
      rawRows.push(rowVals.map(cellText));
    });

    if (rawRows.length === 0) continue;

    const lowerSheet = sheetName.toLowerCase();
    let defaultGender = "Gents";
    if (
      lowerSheet.includes("lad") ||
      lowerSheet.includes("female") ||
      lowerSheet.includes("women")
    ) {
      defaultGender = "Ladies";
    }

    // The header row: the first of the first 15 that names a bhajan column and a singer column (a title row
    // above the table was read as the header; audit P6.13); else the first row with anything in it.
    let headerRowIdx = -1;
    for (let r = 0; r < Math.min(15, rawRows.length); r++) {
      const cols = detectColumns(rawRows[r]);
      if (cols.bhajan_title !== -1 && (cols.lead_name !== -1 || cols.partner_name !== -1)) {
        headerRowIdx = r;
        break;
      }
    }
    if (headerRowIdx === -1) headerRowIdx = rawRows.findIndex((row) => row.some((c) => c.length > 0));
    if (headerRowIdx === -1) continue;

    const rawHeaders = rawRows[headerRowIdx];
    const colMap = detectColumns(rawHeaders);

    let currentLeadName = "";
    let currentPartnerName = "";
    let currentGender = "";
    let currentParticipantGroup = null;
    // A pair whose rows are not together in the sheet is still one pair (audit P6.14: it became two).
    const groupsByKey = new Map();

    for (let r = headerRowIdx + 1; r < rawRows.length; r++) {
      const row = rawRows[r];
      if (row.every((c) => c.length === 0)) continue;

      totalRows++;
      if (totalRows > 5000) {
        throw new Error("File exceeds maximum limit of 5,000 rows.");
      }

      let rawLead = colMap.lead_name !== -1 ? String(row[colMap.lead_name] || "").trim() : "";
      let rawPartner =
        colMap.partner_name !== -1 ? String(row[colMap.partner_name] || "").trim() : "";
      const rawBhajan =
        colMap.bhajan_title !== -1 ? String(row[colMap.bhajan_title] || "").trim() : "";
      const scale = colMap.scale !== -1 ? String(row[colMap.scale] || "").trim() : "";
      const tabla = colMap.tabla !== -1 ? String(row[colMap.tabla] || "").trim() : "";
      const shruti = colMap.shruti !== -1 ? String(row[colMap.shruti] || "").trim() : "";
      const deity = colMap.deity !== -1 ? String(row[colMap.deity] || "").trim() : "";
      const remarks = colMap.remarks !== -1 ? String(row[colMap.remarks] || "").trim() : "";
      const statedGender = colMap.gender !== -1 ? genderFromCell(row[colMap.gender]) : null;
      let rowGender = statedGender || defaultGender;

      if (rawLead.length > 0) {
        currentLeadName = rawLead;
        currentPartnerName = rawPartner;
        currentGender = rowGender;
      } else {
        // A row that continues the pair above takes its gender too, unless it says otherwise.
        rawLead = currentLeadName;
        rawPartner = currentPartnerName;
        rowGender = statedGender || currentGender || defaultGender;
      }

      const isMissingLead = !rawLead;
      const isMissingPartner = !rawPartner;
      const isMissingBhajan = !rawBhajan;

      if (isMissingLead) missingLeadCount++;
      if (isMissingPartner) missingPartnerCount++;
      if (isMissingBhajan) missingBhajanCount++;

      const isInvalid = isMissingLead || isMissingPartner || isMissingBhajan;
      if (isInvalid) invalidRowCount++;

      const bhajanKey = `${rowGender}|${rawBhajan.toLowerCase()}`;
      if (rawBhajan && seenBhajanKeys.has(bhajanKey)) {
        duplicateBhajansCount++;
      } else if (rawBhajan) {
        seenBhajanKeys.add(bhajanKey);
      }

      let matchedMaster = null;
      if (rawBhajan) {
        matchedMaster = masterLookup.get(rawBhajan.toLowerCase()) || null;
      }

      const groupKey = `${rawLead.toLowerCase()}|${rawPartner.toLowerCase()}|${rowGender}`;
      if (!currentParticipantGroup || currentParticipantGroup.groupKey !== groupKey) {
        currentParticipantGroup = groupsByKey.get(groupKey) || null;
      }
      if (!currentParticipantGroup) {
        currentParticipantGroup = {
          tempId: `p_${parsedParticipants.length + 1}`,
          groupKey,
          lead_name: rawLead,
          partner_name: rawPartner,
          gender: rowGender,
          remarks: "",
          isMissingLead,
          isMissingPartner,
          bhajans: []
        };
        groupsByKey.set(groupKey, currentParticipantGroup);
        parsedParticipants.push(currentParticipantGroup);
      }

      if (remarks && !currentParticipantGroup.remarks) {
        currentParticipantGroup.remarks = remarks;
      }

      if (rawBhajan) {
        // A pitch missing from the sheet comes from the Master Bank for this pair's gender
        // (ladies sing at the ladies' pitch), as on the entry form.
        const catalogScale = matchedMaster ? calculateScaleForGender(matchedMaster, rowGender) : "";
        currentParticipantGroup.bhajans.push({
          tempId: `b_${totalRows}`,
          bhajan_title: rawBhajan,
          scale: scale || catalogScale || "",
          // A pitch from the Master Bank follows the pair's gender if it is changed in the preview.
          pitchFromCatalog: !scale && !shruti && Boolean(catalogScale),
          tabla: tabla,
          shruti: shruti || catalogScale || "",
          deity: deity || matchedMaster?.deity || "",
          remarks: remarks,
          master_bhajan_id: matchedMaster ? matchedMaster.id : null,
          matchedTitle: matchedMaster ? matchedMaster.title : null,
          isInvalid: isMissingBhajan
        });
      }
    }
  }

  const totalBhajansDetected = parsedParticipants.reduce((sum, p) => sum + p.bhajans.length, 0);

  return {
    summary: {
      totalRows,
      participantsDetected: parsedParticipants.length,
      bhajansDetected: totalBhajansDetected,
      missingLeadCount,
      missingPartnerCount,
      missingBhajanCount,
      invalidRowCount,
      duplicateBhajansCount,
      hasErrors: missingLeadCount > 0 || missingPartnerCount > 0 || missingBhajanCount > 0
    },
    participants: parsedParticipants
  };
}

function pairKey(lead, partner, gender) {
  return `${String(lead || "").trim().toLowerCase()}|${String(partner || "").trim().toLowerCase()}|${gender}`;
}

// The pairs a Diwali year already has, by pair key, with each pair's bhajan titles (lower case).
async function existingPairs(eventId, transaction) {
  const rows = await DiwaliParticipant.findAll({
    where: { event_id: eventId },
    include: [{ model: DiwaliParticipantBhajan, as: "bhajans", attributes: ["bhajan_title"] }],
    transaction
  });
  const byKey = new Map();
  const titlesById = new Map();
  for (const row of rows) {
    byKey.set(pairKey(row.lead_name, row.partner_name, row.gender), row);
    titlesById.set(row.id, new Set((row.bhajans || []).map((b) => String(b.bhajan_title || "").trim().toLowerCase())));
  }
  return { byKey, titlesById };
}

// Marks in a preview what the year already has: pairs to which the import only adds, bhajans it will skip.
async function markExisting(preview, eventId) {
  if (!eventId) return preview;
  const { byKey, titlesById } = await existingPairs(eventId);
  let existingBhajansCount = 0;
  for (const p of preview.participants) {
    const found = byKey.get(pairKey(p.lead_name, p.partner_name, p.gender));
    p.existing = Boolean(found);
    const titles = found ? titlesById.get(found.id) : null;
    for (const b of p.bhajans) {
      b.existing = Boolean(titles && titles.has(String(b.bhajan_title || "").trim().toLowerCase()));
      if (b.existing) existingBhajansCount++;
    }
  }
  preview.summary.existingBhajansCount = existingBhajansCount;
  return preview;
}

/**
 * Commits verified import payload to database
 */
async function commitImport(eventId, confirmedParticipants) {
  if (
    !confirmedParticipants ||
    !Array.isArray(confirmedParticipants) ||
    confirmedParticipants.length === 0
  ) {
    throw new Error("No participant data provided for import.");
  }

  const t = await sequelize.transaction();
  let createdParticipantsCount = 0;
  let createdBhajansCount = 0;
  let skippedBhajansCount = 0;

  try {
    // A pair this year already has gets only the bhajans it does not have yet: importing the same sheet again
    // made a second copy of every pair (audit P6.14). Pairs match on lead, partner and gender, ignoring case.
    const { byKey: existingByKey, titlesById } = await existingPairs(eventId, t);

    for (const p of confirmedParticipants) {
      const cleanLead = (p.lead_name || "").trim();
      const cleanPartner = (p.partner_name || "").trim();
      const cleanGender = (p.gender || "").trim();

      if (!cleanLead || !cleanPartner) {
        throw new Error(
          `Cannot import: Every record must have both Lead Singer Name and Partner Name. Record with Lead '${cleanLead || "EMPTY"}' and Partner '${cleanPartner || "EMPTY"}' is incomplete.`
        );
      }

      if (!["Gents", "Ladies"].includes(cleanGender)) {
        throw new Error(`Invalid gender '${cleanGender}' for participant ${cleanLead}.`);
      }

      const validBhajans = (p.bhajans || []).filter(
        (b) => (b.bhajan_title || "").trim().length > 0
      );
      if (validBhajans.length === 0) {
        continue;
      }

      const key = pairKey(cleanLead, cleanPartner, cleanGender);
      let participant = existingByKey.get(key);
      let order = 1;
      if (participant) {
        order = ((await DiwaliParticipantBhajan.max("original_order", { where: { participant_id: participant.id }, transaction: t })) || 0) + 1;
      } else {
        participant = await DiwaliParticipant.create(
          {
            event_id: eventId,
            lead_name: cleanLead,
            partner_name: cleanPartner,
            gender: cleanGender,
            remarks: (p.remarks || "").trim()
          },
          { transaction: t }
        );
        createdParticipantsCount++;
        existingByKey.set(key, participant);
        titlesById.set(participant.id, new Set());
      }
      const knownTitles = titlesById.get(participant.id);

      for (const b of validBhajans) {
        const title = (b.bhajan_title || "").trim();
        if (knownTitles.has(title.toLowerCase())) {
          skippedBhajansCount++;
          continue;
        }
        knownTitles.add(title.toLowerCase());
        let masterId = null;
        let masterRow = null;
        if (
          b.master_bhajan_id &&
          !isNaN(parseInt(b.master_bhajan_id, 10)) &&
          parseInt(b.master_bhajan_id, 10) > 0
        ) {
          const parsed = parseInt(b.master_bhajan_id, 10);
          const check = await MasterBhajan.findByPk(parsed, {
            transaction: t,
            attributes: ["id", "shruti", "shruti_female"]
          });
          if (check) {
            masterId = check.id;
            masterRow = check;
          }
        }

        if (!masterId && title) {
          const found = await MasterBhajan.findOne({
            where: sequelize.where(
              sequelize.fn("LOWER", sequelize.col("title")),
              title.toLowerCase()
            ),
            transaction: t,
            attributes: ["id", "shruti", "shruti_female"]
          });
          if (found) {
            masterId = found.id;
            masterRow = found;
          }
        }

        // A pitch the preview took from the Master Bank is for the pair's final gender (it may have been changed
        // in the preview); a pitch from the sheet stays as written.
        let scale = (b.scale || "").trim();
        let shruti = (b.shruti || "").trim();
        if (b.pitchFromCatalog && masterRow) {
          const pitch = calculateScaleForGender(masterRow, cleanGender);
          if (pitch) {
            scale = pitch;
            shruti = pitch;
          }
        }

        await DiwaliParticipantBhajan.create(
          {
            participant_id: participant.id,
            event_id: eventId,
            master_bhajan_id: masterId,
            bhajan_title: title,
            scale,
            tabla: (b.tabla || "").trim(),
            shruti,
            deity: (b.deity || "").trim(),
            remarks: (b.remarks || "").trim(),
            original_order: order++
          },
          { transaction: t }
        );
        createdBhajansCount++;
      }
    }

    await t.commit();
    return {
      success: true,
      createdParticipantsCount,
      createdBhajansCount,
      skippedBhajansCount
    };
  } catch (error) {
    await t.rollback();
    throw error;
  }
}

module.exports = {
  parseExcelBuffer,
  markExisting,
  commitImport,
  validateUploadBuffer
};
