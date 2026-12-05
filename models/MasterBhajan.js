const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");
const MasterBhajan = sequelize.define(
  "MasterBhajan",
  {
    title: { type: DataTypes.STRING, allowNull: false },
    deity: { type: DataTypes.STRING, allowNull: false },
    level: { type: DataTypes.STRING, allowNull: true },
    tempo: { type: DataTypes.STRING, allowNull: true },
    language: { type: DataTypes.STRING, allowNull: true },
    raga: { type: DataTypes.STRING, allowNull: true },
    raga_notes: { type: DataTypes.TEXT, allowNull: true },
    shruti: { type: DataTypes.STRING, allowNull: true },
    shruti_female: { type: DataTypes.STRING, allowNull: true },
    lyrics: { type: DataTypes.TEXT, allowNull: true },
    sheet_filename: { type: DataTypes.STRING, allowNull: true },
    // Its recording (2026-12-02): one link an admin pastes, a YouTube video, a sound file or a page; its page plays
    // it (services/recordingLink.js). Stored in its tidy form.
    recording_url: { type: DataTypes.STRING(500), allowNull: true },
    is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
    // "seed": listed in master_bhajans.json and kept in step with it by the start-up sync.
    // "admin": added in the app (or of unknown origin); the sync never touches it.
    origin: { type: DataTypes.STRING(10), allowNull: false, defaultValue: "admin" },
    // Set when an admin corrects a bhajan; catalogue updates then leave its content alone.
    admin_modified: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    // The title and words in Devanagari (multilingual module L9; Gujarati script is made from them,
    // public/js/ui/scriptConvert.js). `lyrics_deva_from` names the Roman words they were written from
    // (services/devanagariWords.js romanKey): when an admin changes the Roman words, the Devanagari is not shown
    // again until someone checks it. Checked: when an admin ticked them as read. `lyrics_deva_by`: the admin who last
    // saved them in the Songbook's editor; data/bhajan-words-deva.json then leaves them alone.
    title_deva: { type: DataTypes.STRING, allowNull: true },
    lyrics_deva: { type: DataTypes.TEXT, allowNull: true },
    lyrics_deva_from: { type: DataTypes.STRING(32), allowNull: true },
    lyrics_deva_checked_at: { type: DataTypes.DATE, allowNull: true },
    lyrics_deva_by: { type: DataTypes.STRING(100), allowNull: true }
  },
  {
    tableName: "master_bhajans",
    timestamps: false
  }
);
module.exports = MasterBhajan;
