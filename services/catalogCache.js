/**
 * Enterprise In-Memory Catalog Cache Service
 *
 * Caches the active Prashanti Mandir Bhajan catalog (~1,024 entries),
 * pre-computed filter metadata, O(1) ID/title lookup maps, pre-built
 * fuzzyMatcher index, and active Singer directory.
 *
 * Eliminates full-table SQLite scans + O(N) string crunching across
 * /master-bank, /plan-view, /database, /submit-form, /api/master-bhajans/*,
 * /admin/missing-bhajans, and /diwali/*.
 */
const MasterBhajan = require("../models/MasterBhajan");
const Singer = require("../models/Singer");
const { buildMasterIndex } = require("./fuzzyMatcher");

let masterCache = null;
let masterCachePromise = null;
let masterCacheBuiltAt = 0;
const MASTER_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min safety TTL + instant invalidation on write

let singerCache = null;
let singerCachePromise = null;
let singerCacheBuiltAt = 0;
const SINGER_CACHE_TTL_MS = 5 * 60 * 1000;

function normalizeTitleKey(str) {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function buildFilterAggregates(lightRows) {
  const deityMap = new Map();
  const ragaMap = new Map();

  lightRows.forEach((b) => {
    if (b.deity) {
      b.deity
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((d) => {
          let name = d;
          let key = d.toLowerCase();
          if (
            key === "vittala" ||
            key === "vithhala" ||
            key === "vithala" ||
            key === "vitthala"
          ) {
            name = "Vitthala";
            key = "vitthala";
          } else if (
            key === "anjaneya" ||
            key === "aanjaneya" ||
            key === "hanuman" ||
            key === "maruti" ||
            key === "maruthi"
          ) {
            name = "Hanuman";
            key = "hanuman";
          }
          if (!deityMap.has(key)) {
            deityMap.set(key, { name, count: 0 });
          }
          deityMap.get(key).count++;
        });
    }

    if (b.raga) {
      const cleanRaga = b.raga.replace(/~/g, "").trim();
      cleanRaga
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((r) => {
          const key = r.toLowerCase();
          if (!ragaMap.has(key)) {
            ragaMap.set(key, { name: r, count: 0 });
          }
          ragaMap.get(key).count++;
        });
    }
  });

  const uniqueDeities = Array.from(deityMap.values()).sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
  );
  const uniqueTempos = [
    ...new Set(lightRows.map((b) => (b.tempo || "").trim()).filter(Boolean))
  ].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  const uniqueRagas = Array.from(ragaMap.values()).sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
  );

  return { uniqueDeities, uniqueTempos, uniqueRagas };
}

// The letter the Songbook's A-Z index files a title under: its first letter, or "#" when it starts with a number or
// another script (public/js/songbook.js has the same rule).
function titleLetter(title) {
  const m = String(title || "").toUpperCase().match(/[A-Z0-9]/);
  return m && m[0] >= "A" ? m[0] : "#";
}

function compareTitles(a, b) {
  const la = titleLetter(a.title);
  const lb = titleLetter(b.title);
  if (la !== lb) return la < lb ? -1 : 1;
  return String(a.title || "").localeCompare(String(b.title || ""), "en", { sensitivity: "base" }) || a.id - b.id;
}

async function loadMasterCache() {
  const rows = await MasterBhajan.findAll({
    where: { is_active: true },
    order: [["title", "ASC"]],
    raw: true
  });
  // A to Z as people read it (SQLite's order puts every capital before any small letter), by the letter the
  // Songbook's A-Z index files each title under: the list and its index follow this order (redesign R2.5).
  rows.sort(compareTitles);

  const fullById = new Map();
  const byExactLowerTitle = new Map();
  const byNormTitle = new Map();
  const lightList = [];

  for (const r of rows) {
    const hasLyrics = Boolean(r.lyrics && r.lyrics.trim().length > 0);
    const fullItem = {
      id: r.id,
      title: r.title || "",
      deity: r.deity || "",
      level: r.level || "",
      tempo: r.tempo || "",
      raga: r.raga || "",
      raga_notes: r.raga_notes || "",
      shruti: r.shruti || "",
      shruti_female: r.shruti_female || "",
      language: r.language || "",
      lyrics: r.lyrics || "",
      sheet_filename: r.sheet_filename || "",
      recording_url: r.recording_url || "",
      is_active: Boolean(r.is_active),
      has_lyrics: hasLyrics,
      // In Devanagari (multilingual module L9; services/devanagariWords.js decides when they are shown).
      title_deva: r.title_deva || "",
      lyrics_deva: r.lyrics_deva || "",
      lyrics_deva_from: r.lyrics_deva_from || "",
      lyrics_deva_checked_at: r.lyrics_deva_checked_at || null
    };

    const { devanagariIsCurrent } = require("./devanagariWords");
    const lightItem = {
      id: r.id,
      // The title in Devanagari as the Songbook's search compares it (L9), while the words are current.
      titleSearch:
        r.title_deva && devanagariIsCurrent(fullItem)
          ? require("../public/js/ui/i18n").searchKey(r.title_deva)
          : "",
      title: r.title || "",
      deity: r.deity || "",
      level: r.level || "",
      tempo: r.tempo || "",
      raga: r.raga || "",
      raga_notes: r.raga_notes || "",
      shruti: r.shruti || "",
      shruti_female: r.shruti_female || "",
      language: r.language || "",
      sheet_filename: r.sheet_filename || "",
      recording_url: r.recording_url || "",
      is_active: true,
      has_lyrics: hasLyrics
    };

    fullById.set(Number(r.id), fullItem);
    const lowerTitle = (r.title || "").trim().toLowerCase();
    if (lowerTitle && !byExactLowerTitle.has(lowerTitle)) {
      byExactLowerTitle.set(lowerTitle, fullItem);
    }
    const normTitle = normalizeTitleKey(r.title);
    if (normTitle && !byNormTitle.has(normTitle)) {
      byNormTitle.set(normTitle, fullItem);
    }
    lightList.push(lightItem);
  }

  const fuzzyIndex = buildMasterIndex(lightList);
  const aggregates = buildFilterAggregates(lightList);
  // Stemmed title -> bhajan, built once with the catalog (the history page built it again for every visit:
  // 1,024 titles stemmed per request; audit P4.9).
  const { cleanAndStemBhajanTitle } = require("./fuzzyMatcher");
  const byStemmedTitle = new Map();
  for (const item of lightList) {
    const stemmed = cleanAndStemBhajanTitle(item.title);
    if (stemmed && !byStemmedTitle.has(stemmed)) byStemmedTitle.set(stemmed, item);
  }
  // The Songbook's catalog as the browser gets it, built once, with a content version for its URL (it was
  // ~268 KB of JSON inline in every Songbook page; audit P4.6).
  const { getWesternScale } = require("./helpers");
  const { deityTone, deityKey } = require("./deityTone");
  const compactRows = lightList.map((b) => ({
    id: b.id,
    title: b.title,
    deity: b.deity || "",
    tone: deityTone(b.deity), // the deity's colour on the row's tile (redesign R2.5)
    key: deityKey(b.deity), // and its emblem (R7.2)
    tempo: b.tempo || "",
    raga: b.raga || "",
    shruti: b.shruti || "",
    shruti_female: b.shruti_female || "",
    wm: getWesternScale(b.shruti),
    wf: getWesternScale(b.shruti_female),
    level: b.level || "",
    language: b.language || "",
    sheet_filename: b.sheet_filename || "",
    has_lyrics: !!b.has_lyrics,
    // its title in Devanagari, for a search in Hindi or Gujarati script (L9; only where there is one)
    ...(b.titleSearch ? { ts: b.titleSearch } : {}),
    // its recording link, for the admins' editor and the linking script (only on the bhajans that have one)
    ...(b.recording_url ? { recording_url: b.recording_url } : {})
  }));
  const catalogJson = JSON.stringify({ success: true, count: compactRows.length, bhajans: compactRows });
  const catalogVersion = require("node:crypto").createHash("sha256").update(catalogJson).digest("hex").slice(0, 16);

  masterCache = {
    fullRows: Array.from(fullById.values()),
    lightRows: lightList,
    fullById,
    byExactLowerTitle,
    byNormTitle,
    byStemmedTitle,
    fuzzyIndex,
    aggregates,
    catalogJson,
    catalogVersion
  };
  masterCacheBuiltAt = Date.now();
  return masterCache;
}

async function getMasterCatalog(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && masterCache && now - masterCacheBuiltAt < MASTER_CACHE_TTL_MS) {
    return masterCache;
  }
  if (!forceRefresh && masterCachePromise) {
    return masterCachePromise;
  }
  masterCachePromise = loadMasterCache().finally(() => {
    masterCachePromise = null;
  });
  return masterCachePromise;
}

function invalidateMasterCache() {
  masterCache = null;
  masterCacheBuiltAt = 0;
}

async function getSingersCatalog(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && singerCache && now - singerCacheBuiltAt < SINGER_CACHE_TTL_MS) {
    return singerCache;
  }
  if (!forceRefresh && singerCachePromise) {
    return singerCachePromise;
  }
  // A load that was already running when the cache was invalidated (a PIN just changed, say) is not
  // kept: its rows may be from before the change.
  const generation = singerCacheGeneration;
  const loading = Singer.findAll({
    order: [["name", "ASC"]],
    raw: true
  })
    .then((rows) => {
      const byLowerName = new Map();
      const byId = new Map();
      rows.forEach((s) => {
        byId.set(Number(s.id), s);
        const key = (s.name || "").trim().toLowerCase();
        if (key && !byLowerName.has(key)) byLowerName.set(key, s);
      });
      const built = { rows, byLowerName, byId };
      if (generation === singerCacheGeneration) {
        singerCache = built;
        singerCacheBuiltAt = Date.now();
      }
      return built;
    })
    .finally(() => {
      if (singerCachePromise === loading) singerCachePromise = null;
    });
  singerCachePromise = loading;
  return loading;
}

let singerCacheGeneration = 0;

function invalidateSingerCache() {
  singerCacheGeneration += 1;
  singerCache = null;
  singerCacheBuiltAt = 0;
  singerCachePromise = null; // the next caller starts a fresh load
}

// The active catalogue entry with this title (same title ignoring case, or the same letters and
// digits), or null.
function findMasterByTitle(catalog, title) {
  if (!catalog || !title) return null;
  return (
    catalog.byExactLowerTitle.get(String(title).trim().toLowerCase()) ||
    catalog.byNormTitle.get(normalizeTitleKey(title)) ||
    null
  );
}

// The catalogue entry of a submission: its stored master_id first (still right after the
// Master Bank corrected the title), then its title.
function findMasterForSubmission(catalog, submission) {
  if (!catalog || !submission) return null;
  const byId = submission.master_id ? catalog.fullById.get(Number(submission.master_id)) : null;
  return byId || findMasterByTitle(catalog, submission.title);
}

module.exports = {
  getMasterCatalog,
  invalidateMasterCache,
  getSingersCatalog,
  invalidateSingerCache,
  normalizeTitleKey,
  findMasterByTitle,
  findMasterForSubmission,
  titleLetter,
  compareTitles
};

