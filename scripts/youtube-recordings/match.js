"use strict";
// The matching for scripts/link-youtube-recordings.js (2026-12-02): which videos of the two channels are single
// bhajans, and which bhajan of the bank a video is. Pure functions, no network (tests/youtubeRecordings.test.js).
//
// Titles are compared as they sound, not as they are spelt: the same bhajan is "Vighna Nasha" on one side and
// "Vighnanasha" on the other, "Bhagawan" and "Bhagavan", "Shree" and "Sri", "Rama" and "Ram". A title becomes a key:
// its letters folded (aspirates, doubled letters, long vowels, w/v), the spaces taken out; its skeleton is the key
// without the letter a, so "Rama Rama" and "Ram Ram" meet. Two titles with the same key or skeleton are the same; any
// others are scored by how many letter pairs they share (Dice), and only a close score counts.

// The two channels the user named ("1. Sathya Sai Bhajans 2. Prasanthi Mandir Live"), in that order of preference.
const CHANNELS = [
  { id: "UCWW5Z9BGsa14XLFXdRf01TA", name: "Sri Sathya Sai Bhajans", handle: "@SriSathyaSaiBhajans" },
  { id: "UC5j7MGcyU9wh15gbkvNO3aw", name: "Prasanthi Mandir Live", handle: "@PrasanthiMandirLiveRadioSai" }
];

// A single bhajan lasts more than a Short and less than a session or a collection.
const SHORTEST = 75;
const LONGEST = 15 * 60;

// A collection, by its title ("2851 - Pining Rama Bhajans Vol - 12", "10 Popular Ganesha Bhajans", "Medley").
const COLLECTION = /\bvol(?:ume)?\b\.?\s*-?\s*\d|\bmedley\b|\bjukebox\b|\bnon[\s-]?stop\b|\bcollection\b|\bcompilation\b|\bplaylist\b|\bbhajans\b|\bsongs\b|\bmust\s+listen\b/i;
// Not a sung bhajan, by the labels after the title ("Veena & Violin Instrumental", "Stotram", "Live Vedam, Bhajans &
// Arati"): only the labels, since a bhajan may be called "Veena Pani ...".
const NOT_SUNG_LABEL = /\binstrumental\b|\bflute\b|\bveena\b|\bviolin\b|\bsitar\b|\bsantoor\b|\bsaxophone\b|\bmandolin\b|\bnadaswaram\b|\bstotram?\b|\bsuprabhatam\b|\bvedam\b|\barati\b|\baarti\b|\bdiscourse\b|\btalk\b|\bdrama\b|\bdance\b|\bskit\b|\binterview\b|\bdocumentary\b|\bspeech\b|\bnews\b|\bpodcast\b/i;
// ... and by the title itself, for the words no bhajan is called by.
const NOT_SUNG_TITLE = /\bstotram?\b|\bashtakam\b|\bsuprabhatam\b|\bvedam\b|\bdiscourse\b|\binstrumental\b/i;
// Bhagawan's own voice (Sri Sathya Sai Bhajans' "Baba Sings"): a treasure, but the usual rendition comes first.
const BABA_SINGS = /\b(?:baba|swami|bhagawan)\s+sings\b|\bvoice of\b/i;
// Prasanthi Mandir Live: the bhajans sung in the mandir first, then other bhajans, then other devotional songs.
const MANDIR_BHAJAN = /\bprasanthi\s+mandir\s+live\s+bhajans?\b/i;
const OTHER_BHAJAN = /\bbhajans?\b|\bsai\s+kulwant\s+hall\b|\bprasanthi\s+bhajan\s+group\b/i;

const STEM = { jai: "jaya", jay: "jaya", jaye: "jaya" };

// One word, as it sounds.
function foldWord(word) {
  let w = word;
  w = w.replace(/ow/g, "au"); // Gowri, Gauri
  w = w.replace(/([bcdgjkpst])h/g, "$1"); // bh ch dh gh jh kh ph sh th
  w = w.replace(/w/g, "v").replace(/z/g, "j").replace(/q/g, "k").replace(/x/g, "ks");
  w = w.replace(/ee|ii/g, "i").replace(/oo|uu/g, "u");
  w = w.replace(/ayi/g, "ai"); // Sayi, Sai
  w = w.replace(/(.)\1+/g, "$1"); // Vitthala, Vithala; Aananda, Ananda
  w = STEM[w] || w;
  w = w.replace(/ey$/, "e"); // Hey, He; Mathey, Mathe
  return w;
}

// A title without its accents, hashtags and repeat counts ("(2)", "(x3)", "[4]").
function cleanTitle(text) {
  return String(text || "")
    .slice(0, 300)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/#[\p{L}\p{N}_]+/gu, " ")
    .replace(/[([{]\s*(?:x\s*)?\d+\s*(?:x|times)?\s*[)\]}]/gi, " ");
}

// The key of a title: its words folded, without spaces.
function titleKey(text) {
  const words = cleanTitle(text)
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map(foldWord);
  return words.join("").replace(/(.)\1+/g, "$1");
}

const skeleton = (key) => key.replace(/a/g, "");

function uniqueKeys(texts) {
  return [...new Set(texts.map(titleKey).filter((k) => k.length >= 3))];
}

// The bank's title, with and without its optional words: "(Namo) Devi Durga Janani", "Hari Anandamaya Jaya Narayana
// ( Sai )", "Giridhara Bala Gopala... Govinda Govinda Gopala".
function bhajanKeys(title) {
  const t = cleanTitle(title);
  const kept = t.replace(/[()[\]{}]/g, " ").replace(/\.{2,}/g, " ");
  const dropped = t.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").replace(/\.{2,}/g, " ");
  const first = t.split(/\.{2,}/)[0].replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  // A word in brackets at the end is sung first: "Gowri Nandana Gajanana (Hey)", "Hey Gauri Nandana Gajanana".
  const end = t.match(/^(.*?)\(\s*([^)]*?)\s*\)\s*$/);
  const front = end && /[a-z]/i.test(end[2]) ? end[2] + " " + end[1] : "";
  return uniqueKeys([kept, dropped, first, front].filter(Boolean));
}

// A video's title: the bhajan's name (before the first "|", without the channel's number "738 - "), and the labels
// after it.
function videoParts(title) {
  const segments = String(title || "")
    .split(/\s*[|｜]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const main = (segments[0] || "")
    .replace(/^\s*\d{1,5}\s*[-–—.:)]\s*/, "")
    .replace(/[‘’“”"]/g, " ")
    .trim();
  const labels = segments.slice(1);
  const names = [main];
  const dash = main.split(/\s+[-–—]\s+/);
  if (dash.length > 1) names.push(dash[0]);
  names.push(main.replace(/\([^)]*\)/g, " "));
  return { main, labels, keys: uniqueKeys(names) };
}

// "PT1H2M3S" -> 3723.
function parseDuration(iso) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(iso || ""));
  if (!m) return 0;
  return (Number(m[1] || 0) * 24 + Number(m[2] || 0)) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
}

// Is a video a single sung bhajan? { ok, reason, rank } (rank: 0 is the best kind on its channel).
function sortVideo(video) {
  const { main, labels } = videoParts(video.title);
  const all = String(video.title || "");
  if (!main) return { ok: false, reason: "other" };
  if (video.live && video.live !== "none") return { ok: false, reason: "live" };
  if (/#shorts?\b/i.test(all) || video.seconds < SHORTEST) return { ok: false, reason: "short" };
  if (video.seconds > LONGEST) return { ok: false, reason: "long" };
  if (COLLECTION.test(main)) return { ok: false, reason: "collection" };
  if (NOT_SUNG_TITLE.test(main) || labels.some((l) => NOT_SUNG_LABEL.test(l))) return { ok: false, reason: "other" };
  let rank = 0;
  if (video.channel === 0) rank = BABA_SINGS.test(all) ? 1 : 0;
  else rank = labels.some((l) => MANDIR_BHAJAN.test(l)) ? 0 : labels.some((l) => OTHER_BHAJAN.test(l)) ? 1 : 2;
  return { ok: true, reason: "", rank };
}

function letterPairs(key) {
  const pairs = new Map();
  for (let i = 0; i < key.length - 1; i++) {
    const p = key.slice(i, i + 2);
    pairs.set(p, (pairs.get(p) || 0) + 1);
  }
  return pairs;
}

function dice(a, b) {
  if (a.n <= 0 || b.n <= 0) return 0;
  let shared = 0;
  const [small, large] = a.pairs.size <= b.pairs.size ? [a.pairs, b.pairs] : [b.pairs, a.pairs];
  for (const [p, count] of small) {
    const other = large.get(p);
    if (other) shared += Math.min(count, other);
  }
  return (2 * shared) / (a.n + b.n);
}

function keyInfo(key) {
  return { key, skel: skeleton(key), pairs: letterPairs(key), n: key.length - 1 };
}

// How alike two keys are: 1 the same, 0.99 the same skeleton, else the share of letter pairs (only for keys long
// enough for that to mean something).
function similarity(a, b) {
  if (a.key === b.key) return 1;
  if (a.skel.length >= 3 && a.skel === b.skel) return 0.99;
  if (a.key.length < 10 || b.key.length < 10) return 0;
  return dice(a, b);
}

function similarityOfTitles(bhajanTitle, videoTitle) {
  let best = 0;
  for (const a of bhajanKeys(bhajanTitle)) {
    for (const b of videoParts(videoTitle).keys) best = Math.max(best, similarity(keyInfo(a), keyInfo(b)));
  }
  return best;
}

// The order in which a bhajan's videos are preferred: a title that is the same before a close one; then the
// channel (Sri Sathya Sai Bhajans first, as the user listed them); then the kind on that channel; then the closer
// title; then the more watched.
function tier(score) {
  return score >= 0.99 ? 0 : score >= 0.95 ? 1 : 2;
}

function preferred(a, b) {
  return (
    tier(a.score) - tier(b.score) ||
    a.video.channel - b.video.channel ||
    a.rank - b.rank ||
    b.score - a.score ||
    (b.video.views || 0) - (a.video.views || 0)
  );
}

// Each bhajan's videos: { bhajan, status: "found" | "maybe" | "none", pick, candidates, closest, note }.
// - found: the preferred video whose title scores minScore or more, and which no other bhajan fits better;
// - maybe: a title that scores maybeScore or more, but less than minScore, or a video another bhajan fits better;
// - none: nothing close (closest: the nearest title all the same, for the log).
// bhajans: [{ id, title }]; videos: [{ id, title, channel (index in CHANNELS), seconds, views, live }].
function findMatches(bhajans, videos, { minScore = 0.9, maybeScore = 0.8 } = {}) {
  const entries = [];
  const byKey = new Map();
  const bySkeleton = new Map();
  videos.forEach((video) => {
    const sorted = sortVideo(video);
    if (!sorted.ok) return;
    for (const key of videoParts(video.title).keys) {
      const entry = { video, rank: sorted.rank, ...keyInfo(key) };
      entries.push(entry);
      if (!byKey.has(entry.key)) byKey.set(entry.key, []);
      byKey.get(entry.key).push(entry);
      if (entry.skel.length >= 3) {
        if (!bySkeleton.has(entry.skel)) bySkeleton.set(entry.skel, []);
        bySkeleton.get(entry.skel).push(entry);
      }
    }
  });
  // Entries by length: a Dice score of maybeScore needs the shorter key to have at least this share of the longer
  // one's letter pairs, so only keys of about the same length are scored.
  entries.sort((a, b) => a.n - b.n);
  const ratio = maybeScore / (2 - maybeScore);
  const firstAtLeast = (n) => {
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (entries[mid].n < n) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const results = bhajans.map((bhajan) => {
    const found = new Map();
    let closest = null;
    const offer = (entry, score) => {
      if (!closest || score > closest.score) closest = { video: entry.video, score };
      if (score < maybeScore) return;
      const was = found.get(entry.video.id);
      if (!was || score > was.score) found.set(entry.video.id, { video: entry.video, rank: entry.rank, score });
    };
    for (const key of bhajanKeys(bhajan.title)) {
      const own = keyInfo(key);
      (byKey.get(own.key) || []).forEach((e) => offer(e, 1));
      (bySkeleton.get(own.skel) || []).forEach((e) => offer(e, similarity(own, e)));
      if (own.key.length < 10) continue;
      for (let i = firstAtLeast(Math.ceil(own.n * ratio)); i < entries.length && entries[i].n * ratio <= own.n; i++) {
        const e = entries[i];
        if (e.key.length >= 10) offer(e, dice(own, e));
      }
    }
    return { bhajan, candidates: [...found.values()].sort(preferred), closest };
  });

  // Which bhajan each video fits best.
  const bestFor = new Map();
  for (const r of results) {
    for (const c of r.candidates) {
      const was = bestFor.get(c.video.id);
      if (!was || c.score > was.score) bestFor.set(c.video.id, { score: c.score, bhajan: r.bhajan });
    }
  }
  for (const r of results) {
    const close = r.candidates.filter((c) => c.score >= minScore);
    r.pick = close.find((c) => c.score >= bestFor.get(c.video.id).score) || null;
    if (r.pick) {
      r.status = "found";
      r.note = "";
    } else if (r.candidates.length) {
      r.status = "maybe";
      const taken = close.length ? bestFor.get(close[0].video.id).bhajan : null;
      r.note = taken ? "its video fits #" + taken.id + " " + taken.title + " better" : "a close title, not the same";
    } else {
      r.status = "none";
      r.note = "";
    }
    r.candidates = r.candidates.slice(0, 3);
  }
  return results;
}

module.exports = {
  CHANNELS,
  SHORTEST,
  LONGEST,
  foldWord,
  titleKey,
  bhajanKeys,
  videoParts,
  parseDuration,
  sortVideo,
  similarityOfTitles,
  findMatches
};
