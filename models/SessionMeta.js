const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");
const SessionMeta = sequelize.define(
  "SessionMeta",
  {
    session_date: { type: DataTypes.DATEONLY, primaryKey: true },
    is_locked: { type: DataTypes.BOOLEAN, defaultValue: false },
    // Cancelled or moved (release plan S8d; services/sessionCancel.js): when, the coordinators' reason (shown as
    // written), the day it moved to, and the bhajans put aside to come back if it is restored (JSON).
    cancelled_at: { type: DataTypes.DATE, allowNull: true },
    cancel_note: { type: DataTypes.STRING(250), allowNull: true },
    moved_to: { type: DataTypes.DATEONLY, allowNull: true },
    cancelled_entries: { type: DataTypes.TEXT, allowNull: true },
    // Who plays (release plan S8e): {"harmonium":"…","tabla":"…","other":"…"}, the names as written.
    accompanists: { type: DataTypes.TEXT, allowNull: true }
  },
  {
    tableName: "session_meta",
    timestamps: false
  }
);
module.exports = SessionMeta;
