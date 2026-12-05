/**
 * The admin Languages page (multilingual module L6, /admin/languages): every phrase of the app in English, Hindi
 * and Gujarati side by side, with the deity and raag names. An admin corrects a phrase in place or goes back to the
 * shipped text; the change shows on every page at once (services/uiTranslations.js). The whole list can be
 * downloaded as an Excel file for review and the corrected file uploaded again: the page shows what would change,
 * then applies it. Every change goes in the audit log. The page itself is English, like every admin page.
 */
"use strict";

const ExcelJS = require("exceljs");
const i18n = require("../services/i18n");
const uiTranslations = require("../services/uiTranslations");
const { usage, groupOf } = require("../services/i18nUsage");
const { recordAudit } = require("../services/auditLog");
const { serverFailed } = require("../services/errorResponse");

const LANGS = ["en", "hi", "gu"];
const NAMES = { en: "English", hi: "Hindi", gu: "Gujarati" };
const COLUMNS = { key: "Key", group: "Page", en: "English", hi: "Hindi", gu: "Gujarati" };

function adminName(req) {
  const admin = (req.session && req.session.admin) || {};
  return String(admin.display_name || admin.displayName || admin.username || "admin").slice(0, 100);
}

const short = (text) => {
  const s = String(text || "").replace(/\s+/g, " ");
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
};

/** Every phrase, as the list shows it. */
function rows() {
  const keys = i18n.keys();
  const used = usage(keys);
  return keys.map((key) => {
    const row = { key, group: groupOf(key), used: used[key] || [], text: {}, shipped: {}, corrected: {} };
    for (const l of LANGS) {
      row.text[l] = i18n.currentText(l, key);
      row.shipped[l] = i18n.shippedText(l, key);
      row.corrected[l] = row.text[l] !== (row.shipped[l] || (l === "en" ? "" : i18n.currentText("en", key)));
    }
    return row;
  });
}

exports.showPage = (req, res) => {
  // Its own small sheet, loaded by this page only (the admin pages' shared sheet has a size budget).
  res.render("admin-languages", { page: "languages", pageTitle: "Languages", pageCSS: "sandhya/pages/languages.css", pageCSSRev: "l6-1" });
};

exports.list = (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ success: true, rows: rows() });
  } catch (error) {
    return serverFailed(req, res, error, "load the phrases");
  }
};

exports.save = async (req, res) => {
  try {
    const { key, locale, text } = req.body || {};
    const out = await uiTranslations.save(String(locale || ""), String(key || ""), text, adminName(req));
    if (!out.ok) return res.status(400).json({ success: false, error: out.problem });
    await recordAudit(req, "LANGUAGE_EDIT", `${NAMES[locale]} · ${key}`, `"${short(out.previous)}" -> "${short(out.text)}"`);
    res.json({ success: true, text: out.text, corrected: out.corrected });
  } catch (error) {
    return serverFailed(req, res, error, "save the phrase");
  }
};

exports.reset = async (req, res) => {
  try {
    const { key, locale } = req.body || {};
    if (!LANGS.includes(locale) || !i18n.shippedText("en", String(key || ""))) {
      return res.status(400).json({ success: false, error: "There is no such phrase." });
    }
    const out = await uiTranslations.reset(locale, key);
    await recordAudit(req, "LANGUAGE_RESET", `${NAMES[locale]} · ${key}`, `"${short(out.previous)}" -> the shipped "${short(out.text)}"`);
    res.json({ success: true, text: out.text, corrected: false });
  } catch (error) {
    return serverFailed(req, res, error, "go back to the shipped text");
  }
};

// ---------- The Excel file ----------

exports.download = async (req, res) => {
  try {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Bhajan Planner";
    const sheet = workbook.addWorksheet("Phrases", { views: [{ state: "frozen", ySplit: 1 }] });
    sheet.columns = [
      { header: COLUMNS.key, key: "key", width: 34 },
      { header: COLUMNS.group, key: "group", width: 20 },
      { header: COLUMNS.en, key: "en", width: 60 },
      { header: COLUMNS.hi, key: "hi", width: 60 },
      { header: COLUMNS.gu, key: "gu", width: 60 }
    ];
    sheet.getRow(1).font = { bold: true };
    for (const row of rows()) sheet.addRow({ key: row.key, group: row.group, en: row.text.en, hi: row.text.hi, gu: row.text.gu });
    for (const col of ["en", "hi", "gu"]) sheet.getColumn(col).alignment = { wrapText: true, vertical: "top" };
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="bhajan-planner-phrases.xlsx"');
    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    return serverFailed(req, res, error, "make the phrases file");
  }
};

// A cell's text: plain, rich text or a formula's result.
function cellText(cell) {
  const v = cell && cell.value;
  if (v == null) return "";
  if (typeof v === "object") {
    if (Array.isArray(v.richText)) return v.richText.map((p) => p.text).join("");
    if (v.result != null) return String(v.result);
    if (v.text != null) return String(v.text);
  }
  return String(v);
}

/** What the uploaded file would change: [{ key, locale, from, to, problem }]. */
async function changesIn(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) return { error: "The file has no sheet." };
  const header = {};
  sheet.getRow(1).eachCell((cell, col) => {
    const name = cellText(cell).trim().toLowerCase();
    for (const [id, title] of Object.entries(COLUMNS)) if (name === title.toLowerCase()) header[id] = col;
  });
  if (!header.key) return { error: 'The first row must name the columns, with "Key" among them (as in the downloaded file).' };
  const known = new Set(i18n.keys());
  const changes = [];
  const unknown = [];
  sheet.eachRow((row, n) => {
    if (n === 1) return;
    const key = cellText(row.getCell(header.key)).trim();
    if (!key) return;
    if (!known.has(key)) {
      unknown.push(key);
      return;
    }
    for (const locale of LANGS) {
      if (!header[locale]) continue;
      const to = cellText(row.getCell(header[locale])).trim();
      const from = i18n.currentText(locale, key);
      // An empty cell changes nothing (go back to the shipped text on the page itself).
      if (!to || to === from) continue;
      changes.push({ key, locale, from, to, problem: uiTranslations.problemWith(locale, key, to) });
    }
  });
  return { changes, unknown: unknown.slice(0, 20), unknownCount: unknown.length };
}

exports.upload = async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) return res.status(400).json({ success: false, error: "Choose the Excel file first." });
    const out = await changesIn(req.file.buffer);
    if (out.error) return res.status(400).json({ success: false, error: out.error });
    res.json({ success: true, ...out });
  } catch (error) {
    if (error && /zip|end of central directory|Corrupted/i.test(String(error.message))) {
      return res.status(400).json({ success: false, error: "That file could not be read as an Excel file (.xlsx)." });
    }
    return serverFailed(req, res, error, "read the phrases file");
  }
};

exports.apply = async (req, res) => {
  try {
    const list = Array.isArray(req.body && req.body.changes) ? req.body.changes.slice(0, 5000) : [];
    if (!list.length) return res.status(400).json({ success: false, error: "There is nothing to apply." });
    let saved = 0;
    const refused = [];
    for (const c of list) {
      const out = await uiTranslations.save(String(c.locale || ""), String(c.key || ""), c.text, adminName(req), { reload: false });
      if (out.ok) saved += 1;
      else refused.push({ key: c.key, locale: c.locale, problem: out.problem });
    }
    await uiTranslations.loadIntoMemory();
    await recordAudit(req, "LANGUAGE_UPLOAD", `${saved} phrase${saved === 1 ? "" : "s"}`, refused.length ? `${refused.length} refused` : "");
    res.json({ success: true, saved, refused });
  } catch (error) {
    return serverFailed(req, res, error, "apply the phrases file");
  }
};
