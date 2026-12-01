// The admin top bar's search (redesign R4.1): singers, bhajans and sessions in one place, from the cached singers and
// Songbook lists and the dates sessions were held or are planned on. A session is found by any words of its date
// ("3 dec", "december 2026", "2026-12-03", "3/12"); each word must start a word of the date.
"use strict";

const { Sequelize } = require("sequelize");
const BhajanSubmission = require("../models/BhajanSubmission");
const SessionPermission = require("../models/SessionPermission");
const { getMasterCatalog, getSingersCatalog } = require("../services/catalogCache");
const { deityTone, deityInitial } = require("../services/deityTone");
const { serverFailed } = require("../services/errorResponse");

const SHOWN = 12;

// The words a session's date is found by: "thursday 3 december 2026 2026-12-03 3/12/2026 3/12".
function dateWords(date) {
  const [y, m, d] = date.split("-").map(Number);
  const noon = new Date(Date.UTC(y, m - 1, d, 12));
  const long = noon.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return `${long} ${date} ${d}/${m}/${y} ${d}/${m}`.toLowerCase().replace(/,/g, "").split(/\s+/);
}

function matchesDate(words, tokens) {
  return tokens.every((t) => words.some((w) => w.startsWith(t)));
}

exports.search = async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 80);
  const lower = q.toLowerCase();
  const tokens = lower.split(/\s+/).filter(Boolean);
  const result = { singers: [], bhajans: [], sessions: [], more: { singers: 0, bhajans: 0, sessions: 0 } };
  try {
    if (q) {
      const [singers, catalog, sessionRows, planned] = await Promise.all([
        getSingersCatalog(),
        getMasterCatalog(),
        BhajanSubmission.findAll({
          attributes: ["session_date", [Sequelize.fn("COUNT", Sequelize.col("id")), "count"]],
          group: ["session_date"],
          order: [["session_date", "DESC"]],
          raw: true
        }),
        SessionPermission.findAll({ attributes: ["date", "description"], raw: true })
      ]);

      const singerHits = singers.rows.filter((s) => tokens.every((t) => String(s.name || "").toLowerCase().includes(t)));
      result.singers = singerHits.slice(0, SHOWN).map((s) => ({
        id: s.id,
        name: s.name,
        voice: /^f/i.test(String(s.gender || "")) ? "Ladies" : /^m/i.test(String(s.gender || "")) ? "Gents" : "",
        scale: s.preferred_scale || ""
      }));
      result.more.singers = Math.max(0, singerHits.length - SHOWN);

      const bhajanHits = (catalog.lightRows || []).filter((b) => tokens.every((t) => String(b.title || "").toLowerCase().includes(t)));
      result.bhajans = bhajanHits.slice(0, SHOWN).map((b) => ({
        id: b.id,
        title: b.title,
        deity: b.deity || "",
        raga: b.raga || "",
        tone: deityTone(b.deity),
        initial: deityInitial(b.deity)
      }));
      result.more.bhajans = Math.max(0, bhajanHits.length - SHOWN);

      const byDate = new Map();
      for (const r of sessionRows) if (r.session_date) byDate.set(r.session_date, { date: r.session_date, count: Number(r.count) || 0, special: "" });
      for (const p of planned) {
        if (!p.date) continue;
        const known = byDate.get(p.date);
        if (known) known.special = p.description || "Special session";
        else byDate.set(p.date, { date: p.date, count: 0, special: p.description || "Special session" });
      }
      const sessionHits = Array.from(byDate.values())
        .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s.date) && matchesDate(dateWords(s.date), tokens))
        .sort((a, b) => b.date.localeCompare(a.date));
      result.sessions = sessionHits.slice(0, SHOWN).map((s) => {
        const [y, m, d] = s.date.split("-").map(Number);
        const noon = new Date(Date.UTC(y, m - 1, d, 12));
        return {
          ...s,
          label: noon.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).replace(",", "")
        };
      });
      result.more.sessions = Math.max(0, sessionHits.length - SHOWN);
    }

    res.render("admin-search", {
      pageTitle: q ? `Search: ${q}` : "Search",
      page: "search",
      q,
      adminSearchQuery: q,
      result,
      found: result.singers.length + result.bhajans.length + result.sessions.length
    });
  } catch (err) {
    serverFailed(req, res, err, "search");
  }
};
