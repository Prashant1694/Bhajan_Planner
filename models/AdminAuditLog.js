const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");

// Who did which sensitive thing (audit P2.8). Kept apart from the activity log, which is purged and
// pruned; nothing in the app deletes these rows.
const AdminAuditLog = sequelize.define(
  "AdminAuditLog",
  {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true
    },
    admin_id: {
      type: DataTypes.INTEGER,
      allowNull: true
    },
    admin_name: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: ""
    },
    admin_role: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: ""
    },
    action: {
      type: DataTypes.STRING,
      allowNull: false // e.g. "SINGER_PIN_RESET", "NOTIFY_ALL_DEVICES"
    },
    target: {
      type: DataTypes.STRING,
      allowNull: true // what it was done to, e.g. "singer 12 (Asha Rao)" or "session 2026-11-26"
    },
    details: {
      type: DataTypes.TEXT,
      allowNull: true
    },
    ip_address: {
      type: DataTypes.STRING,
      allowNull: true
    }
  },
  {
    tableName: "admin_audit_log",
    timestamps: true,
    createdAt: "created_at",
    updatedAt: false,
    indexes: [{ fields: ["created_at"] }, { fields: ["action"] }]
  }
);

module.exports = AdminAuditLog;
