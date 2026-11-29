// Pitch (scale) of a Master Bank bhajan for a gents or ladies pair, matching the Thursday
// submission form. Shared by the Diwali entry autocomplete and the Excel import.

// The ladies' pitch derived from the gents' one when the catalogue has no ladies' pitch.
function femaleFallbackShruti(maleShruti) {
  const match = String(maleShruti || "")
    .trim()
    .match(/^(1|1\.5|2|2\.5|3|4|4\.5|5|5\.5|6|6\.5|7)\s*([pPmM])?$/i);
  if (!match) return maleShruti || "";
  const values = ["1", "1.5", "2", "2.5", "3", "4", "4.5", "5", "5.5", "6", "6.5", "7"];
  let pitch = values.indexOf(match[1]);
  if (pitch === -1) return maleShruti || "";
  const suffix = (match[2] || "").toUpperCase();
  if (suffix === "M") pitch = (pitch + 5) % 12;
  const femalePitch = (pitch - 5 + 12) % 12;
  return `${values[femalePitch]}P`;
}

function calculateScaleForGender(bhajan, gender) {
  if (!bhajan) return "";
  const isFemale = gender === "Ladies" || gender === "Female";
  const rawFemale = String(bhajan.shruti_female || "").trim();
  const rawMale = String(bhajan.shruti || "").trim();
  const cleanFemale = rawFemale === "#N/A" || !rawFemale ? "" : rawFemale;
  const cleanMale = rawMale === "#N/A" || !rawMale ? "" : rawMale;

  if (isFemale) {
    if (cleanFemale) return cleanFemale;
    if (cleanMale) return femaleFallbackShruti(cleanMale);
    return "";
  }
  return cleanMale;
}

module.exports = { femaleFallbackShruti, calculateScaleForGender };
