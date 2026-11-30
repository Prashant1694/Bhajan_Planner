const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");

// The event keys of deleted notifications (audit P3.9). The scheduler recognises a notification it already
// sent by its event key ("schedule_published:2026-12-03"); deleting the row used to let it create and push
// the same notification to everyone again within 15 minutes. A key listed here is never created again.
const NotificationTombstone = sequelize.define(
  "NotificationTombstone",
  {
    event_key: {
      type: DataTypes.STRING,
      primaryKey: true
    },
    title: {
      type: DataTypes.STRING,
      allowNull: true
    },
    deleted_at: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW
    }
  },
  {
    tableName: "notification_tombstones",
    timestamps: false
  }
);

module.exports = NotificationTombstone;
