const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");

const PushSubscription = sequelize.define(
  "PushSubscription",
  {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true
    },
    singer_id: {
      type: DataTypes.INTEGER,
      allowNull: false
    },
    device_id: {
      type: DataTypes.STRING,
      allowNull: false
    },
    endpoint: {
      type: DataTypes.TEXT,
      allowNull: false,
      unique: true
    },
    p256dh: {
      type: DataTypes.TEXT,
      allowNull: true
    },
    auth: {
      type: DataTypes.TEXT,
      allowNull: true
    },
    enabled: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: true
    },
    // The language the phone was in when it subscribed (multilingual module L8): its pushes use it when its singer
    // has not chosen one. "en" | "hi" | "gu".
    locale: {
      type: DataTypes.STRING(5),
      allowNull: true
    },
    // The kinds of push this phone turned off (release plan S7a, services/pushKinds.js): ",lineup,news,", or null.
    muted: {
      type: DataTypes.TEXT,
      allowNull: true
    }
  },
  {
    tableName: "push_subscriptions",
    timestamps: true,
    createdAt: "created_at",
    updatedAt: "updated_at"
  }
);

module.exports = PushSubscription;
