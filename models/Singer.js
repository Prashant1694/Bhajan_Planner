const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");

const Singer = sequelize.define(
  "Singer",
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    name: { type: DataTypes.STRING, allowNull: false, unique: true },
    gender: { type: DataTypes.STRING, allowNull: true },
    pin: { type: DataTypes.STRING, allowNull: true },
    pin_set_at: { type: DataTypes.DATE, allowNull: true },
    last_login_at: { type: DataTypes.DATE, allowNull: true },
    preferred_scale: { type: DataTypes.STRING, allowNull: true },
    auth_token: { type: DataTypes.STRING, allowNull: true },
    failed_attempts: { type: DataTypes.INTEGER, defaultValue: 0, allowNull: false },
    locked_until: { type: DataTypes.DATE, allowNull: true },
    unavailable_dates: { type: DataTypes.TEXT, allowNull: true },
    // PIN safety (audit P2.6, services/singerPinService.js)
    pin_version: { type: DataTypes.INTEGER, defaultValue: 0, allowNull: false }, // bumped on change / reset
    pin_failed_at: { type: DataTypes.DATE, allowNull: true }, // the last failed attempt
    setup_code_hash: { type: DataTypes.STRING, allowNull: true }, // one-time code for the first PIN
    setup_code_expires_at: { type: DataTypes.DATE, allowNull: true },
    trusted_device_hash: { type: DataTypes.STRING, allowNull: true }, // the device of the last sign-in
    preferred_language: { type: DataTypes.STRING(5), allowNull: true } // "en" | "hi" | "gu" (services/i18n.js)
  },
  {
    tableName: "singer_dictionary",
    timestamps: false,
    defaultScope: {
      attributes: { exclude: ["pin", "auth_token", "setup_code_hash", "trusted_device_hash"] }
    },
    scopes: {
      withSecrets: {
        attributes: { include: ["pin", "auth_token", "setup_code_hash", "trusted_device_hash"] }
      }
    }
  }
);

module.exports = Singer;
