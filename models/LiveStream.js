const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");

const LiveStream = sequelize.define(
  "LiveStream",
  {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true
    },
    status: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: "offline"
    },
    title: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: "Live Bhajan Session"
    },
    session_date: {
      type: DataTypes.DATEONLY,
      allowNull: true
    },
    bitrate_kbps: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 320
    },
    access_mode: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: "public"
    },
    current_submission_id: {
      type: DataTypes.INTEGER,
      allowNull: true
    },
    current_bhajan_title: {
      type: DataTypes.STRING,
      allowNull: true
    },
    current_singer_name: {
      type: DataTypes.STRING,
      allowNull: true
    },
    current_master_id: {
      type: DataTypes.INTEGER,
      allowNull: true
    },
    started_by_admin_id: {
      type: DataTypes.INTEGER,
      allowNull: true
    },
    started_by_name: {
      type: DataTypes.STRING,
      allowNull: true
    },
    started_at: {
      type: DataTypes.DATE,
      allowNull: true
    },
    ended_at: {
      type: DataTypes.DATE,
      allowNull: true
    },
    peak_listeners: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0
    },
    // SHA-256 of the broadcaster's current ingest token: its studio can resume the stream after the app
    // restarted (audit P3.3). The token itself is never stored.
    ingest_token_hash: {
      type: DataTypes.STRING(64),
      allowNull: true
    },
    // Why it ended: stopped, replaced, broadcaster_lost, no_broadcaster or restart (the last two of
    // "restart" and "broadcaster_lost" can be resumed for a while).
    end_reason: {
      type: DataTypes.STRING(30),
      allowNull: true
    },
    created_at: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW
    },
    updated_at: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW
    }
  },
  {
    tableName: "live_streams",
    timestamps: false,
    indexes: [
      { fields: ["status"] },
      { fields: ["started_at"] }
    ]
  }
);

module.exports = LiveStream;
