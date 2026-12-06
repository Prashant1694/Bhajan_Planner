// "Our recordings of this bhajan" (release plan S7d): on a bhajan's page, the session recordings where the group sang
// it, newest first. A recording's marker counts when its lineup entry is linked to this bhajan, or its title is the
// bhajan's. Each one carries where the bhajan starts and where it ends (its own end, else the next bhajan's start,
// else the recording's end), so the player can play just this bhajan, and repeat it.
"use strict";

const { Op } = require("sequelize");
const sequelize = require("../config/database");
const SessionAudio = require("../models/SessionAudio");
const SessionAudioTimestamp = require("../models/SessionAudioTimestamp");

const SHOWN = 6;

async function recordingsOf(bhajan, { limit = SHOWN } = {}) {
  if (!bhajan || !bhajan.id) return [];
  const title = String(bhajan.title || "").trim().toLowerCase();
  const marks = await SessionAudioTimestamp.findAll({
    where: {
      [Op.or]: [
        { "$submission.master_id$": bhajan.id },
        title ? sequelize.where(sequelize.fn("lower", sequelize.fn("trim", sequelize.col("SessionAudioTimestamp.bhajan_title"))), title) : null
      ].filter(Boolean)
    },
    include: [
      { model: SessionAudio, as: "sessionAudio", where: { is_published: true }, attributes: ["id", "session_date", "audio_url", "duration_seconds", "title"] },
      { association: "submission", required: false, attributes: ["id", "master_id"] }
    ],
    order: [[{ model: SessionAudio, as: "sessionAudio" }, "session_date", "DESC"], ["start_seconds", "ASC"]],
    subQuery: false
  });

  // One per recording: the first time it was sung in that session.
  const seen = new Set();
  const picked = [];
  for (const m of marks) {
    const audio = m.sessionAudio;
    if (!audio || !audio.audio_url || seen.has(audio.id)) continue;
    seen.add(audio.id);
    picked.push(m);
    if (picked.length >= limit) break;
  }
  if (!picked.length) return [];

  // Where each one ends: its own end, else the next marker's start in that recording, else the recording's end.
  const nexts = await SessionAudioTimestamp.findAll({
    where: { session_audio_id: picked.map((m) => m.session_audio_id) },
    attributes: ["session_audio_id", "start_seconds"],
    raw: true
  });
  return picked.map((m) => {
    const start = Math.max(0, Number(m.start_seconds) || 0);
    const later = nexts
      .filter((n) => n.session_audio_id === m.session_audio_id && Number(n.start_seconds) > start)
      .map((n) => Number(n.start_seconds));
    const own = Number(m.end_seconds) > start ? Number(m.end_seconds) : null;
    const end = own || (later.length ? Math.min(...later) : Number(m.sessionAudio.duration_seconds) > start ? Number(m.sessionAudio.duration_seconds) : null);
    return {
      date: String(m.sessionAudio.session_date),
      url: m.sessionAudio.audio_url,
      singer: m.singer_name || "",
      title: m.bhajan_title || bhajan.title,
      start,
      end
    };
  });
}

module.exports = { recordingsOf, SHOWN };
