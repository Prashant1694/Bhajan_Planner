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
    admin_modified: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false }
  },
  {
    tableName: "master_bhajans",
    timestamps: false
  }
);
module.exports = MasterBhajan;
