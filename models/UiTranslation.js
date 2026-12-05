const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");

// An admin's correction of one phrase in one language (multilingual module L6, the Languages page): laid over the
// shipped text of locales/<lang>.json by services/uiTranslations.js. No row means the shipped text.
const UiTranslation = sequelize.define(
  "UiTranslation",
  {
    id: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      autoIncrement: true
    },
    locale: {
      type: DataTypes.STRING(5),
      allowNull: false // "en", "hi" or "gu"
    },
    key: {
      type: DataTypes.STRING(200),
      allowNull: false // e.g. "hub.pin.title"
    },
    text: {
      type: DataTypes.TEXT,
      allowNull: false
    },
    updated_by: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: ""
    }
  },
  {
    tableName: "ui_translations",
    timestamps: true,
    createdAt: false,
    updatedAt: "updated_at",
    indexes: [{ unique: true, fields: ["locale", "key"] }]
  }
);

module.exports = UiTranslation;
