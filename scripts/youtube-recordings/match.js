"use strict";
// The matching for scripts/link-youtube-recordings.js (2026-12-02): which videos of the two channels are single
// bhajans, and which bhajan of the bank a video is. Pure functions, no network (tests/youtubeRecordings.test.js).
//
// Titles are compared as they sound, not as they are spelt: the same bhajan is "Vighna Nasha" on one side and
// "Vighnanasha" on the other, "Bhagawan" and "Bhagavan", "Shree" and "Sri", "Rama" and "Ram". A title becomes a key:
// its letters folded (aspirates, doubled letters, long vowels, w/v), the spaces taken out; its skeleton is the key
// without the letter a, so "Rama Rama" and "Ram Ram" meet. Two titles with the same key or skeleton are the same; any
// others are scored by how many letter pairs they share (Dice), and only a close score counts.
//
// A title only says which bhajan a video may be: one first line can begin several bhajans (the bank has "Hari Om
// Namah Shivaya" and "Hari Om Namah Shivaya (2)"; the channel sings a "Govinda Madhava Gopala Keshava" that is neither
// of the bank's). Both channels give the words in each video's description, and the bank has them too, so the words
// decide (the user's dry run of 2 December 2026 showed it): the same bhajan shares nearly all its words beyond the
// title, another one with the same first line only a few. The title alone decides only where a side has no words.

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
// Sri Sathya Sai Bhajans: the usual rendition first, then a festival's or a day's special one ("Ladies Day Special |
// Unplugged", "Fusion"), then Bhagawan's own voice ("Baba Sings": a treasure, but not the tune most sing).
const SPECIAL = /\bspecial\b|\bunplugged\b|\bfusion\b|\boffering\b|\bremix\b/i;
const BABA_SINGS = /\b(?:baba|swami|bhagawan)\s+sings\b|\bvoice of\b|\bdivine\s+voice\b/i;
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
  const kept = t.replace(/[()[\]{}]/g, " ").replace(/\.{2,}|…/g, " ");
  const dropped = t.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").replace(/\.{2,}|…/g, " ");
  const first = t.split(/\.{2,}|…/)[0].replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  // A word in brackets at the end is sung first: "Gowri Nandana Gajanana (Hey)", "Hey Gauri Nandana Gajanana".
  const end = t.match(/^(.*?)\(\s*([^)]*?)\s*\)\s*$/);
  const front = end && /[a-z]/i.test(end[2]) ? end[2] + " " + end[1] : "";
  return uniqueKeys([kept, dropped, first, front].filter(Boolean));
}

// A word some titles carry after the bhajan's name itself: "335 - Daya Karo Hey Karuna Nidhan Sai Unplugged".
const TRAILING_LABEL = /\s+(?:unplugged|fusion|remix|reprise)\s*$/i;

// A video's title: the bhajan's name (before the first "|", without the channel's number "738 - " or a last
// "Unplugged"), and the labels after it; special: it said "Unplugged" or the like after the name.
function videoParts(title) {
  const segments = String(title || "")
    .split(/\s*[|｜]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const named = (segments[0] || "")
    .replace(/^\s*\d{1,5}\s*[-–—.:)]\s*/, "")
    .replace(/[‘’“”"]/g, " ")
    .trim();
  const main = named.replace(TRAILING_LABEL, "").trim() || named;
  const labels = segments.slice(1);
  const names = [main];
  const dash = main.split(/\s+[-–—]\s+/);
  if (dash.length > 1) names.push(dash[0]);
  names.push(main.replace(/\([^)]*\)/g, " "));
  return { main, labels, keys: uniqueKeys(names), special: main !== named };
}

// "PT1H2M3S" -> 3723.
function parseDuration(iso) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(iso || ""));
  if (!m) return 0;
  return (Number(m[1] || 0) * 24 + Number(m[2] || 0)) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
}

// Is a video a single sung bhajan? { ok, reason, rank } (rank: 0 is the best kind on its channel).
function sortVideo(video) {
  const { main, labels, special } = videoParts(video.title);
  const all = String(video.title || "");
  if (!main) return { ok: false, reason: "other" };
  if (video.live && video.live !== "none") return { ok: false, reason: "live" };
  if (/#shorts?\b/i.test(all) || video.seconds < SHORTEST) return { ok: false, reason: "short" };
  if (video.seconds > LONGEST) return { ok: false, reason: "long" };
  if (COLLECTION.test(main)) return { ok: false, reason: "collection" };
  if (NOT_SUNG_TITLE.test(main) || labels.some((l) => NOT_SUNG_LABEL.test(l))) return { ok: false, reason: "other" };
  let rank = 0;
  if (video.channel === 0) rank = BABA_SINGS.test(all) ? 2 : special || labels.some((l) => SPECIAL.test(l)) ? 1 : 0;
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

function bestSimilarity(keysA, keysB) {
  let best = 0;
  for (const a of keysA) for (const b of keysB) best = Math.max(best, similarity(a, b));
  return best;
}

function similarityOfTitles(bhajanTitle, videoTitle) {
  return bestSimilarity(bhajanKeys(bhajanTitle).map(keyInfo), videoParts(videoTitle).keys.map(keyInfo));
}

// ---------------------------------------------------------------- the words
// Where a description gives the words: after "Lyrics:" / "Lyrics -" (both channels), up to "Meaning:" or the
// channel's notices ("Regular Prasanthi Mandir Schedule", "For feedback ..."), past a sloka sung before the bhajan.
// Without that heading (Sri Sathya Sai Bhajans often gives the words right after its tags), the first lines after the
// tags, or the lines just above "Meaning:" or the notices, when they begin with the video's own title: an
// introduction or a concert's note is never taken for words.
const WORDS_MARK = /^\s*(?:bhajan\s+)?lyrics?(?:\s*(?:&|and)\s*meanings?)?\s*(?:[:\-–—]|$)/i;
const MEANING_MARK = /^\s*(?:word[\s-]+(?:by[\s-]+word[\s-]+)?)?(?:meanings?|translations?|explanations?)\b/i;
const NOTICE = /^\s*(?:regular\s+prasanthi|prasanthi\s+mandir\s+schedule|for\s+feedback|website|social\s+media|youtube\s+channels?|explore\s+more|prasanthi\s+connect|subscribe|follow\s+us|veda\s+chanting|morning\s*$|evening\s*$)/i;
const SLOKA_MARK = /^\s*(?:sh?lokam?|prayer|dhyanam?)\s*[:\-–—]?\s*$/i;
// A line of prose (an introduction, a translation) has English words a sung line does not, or is long.
const PROSE = /\b(?:the|and|of|are|who|which|this|that|let|we|our|you|your|with|for|his|her|from|was|were|be|by|as|it|its|into|upon|all|one)\b/gi;

function sungLine(line) {
  if (/https?:|www\.|@|#|\d{3,}|\d:\d/.test(line)) return false;
  if (line.split(/\s+/).length > 15) return false;
  return (line.match(PROSE) || []).length < 3;
}

// The first sung lines from a line on (blank lines and tags before them passed over).
function sungFrom(lines, start) {
  let i = start;
  while (i < lines.length && (!lines[i] || lines[i].startsWith("#"))) i++;
  const out = [];
  for (; i < lines.length && out.length < 40; i++) {
    const line = lines[i];
    if (!line) continue;
    if (MEANING_MARK.test(line) || NOTICE.test(line) || !sungLine(line)) break;
    out.push(line);
  }
  return out;
}

// The words a video's description gives, line by line ([] when it gives none). title: the video's, to tell where
// words without a heading begin (and where a sloka before the bhajan ends).
function wordsOfDescription(text, title = "") {
  const lines = String(text || "")
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.trim());
  const isTitle = (line) => Boolean(title) && similarityOfTitles(line, title) >= 0.8;
  const fromTitle = (block) => {
    const at = block.findIndex(isTitle);
    return at >= 0 && block.length - at >= 2 ? block.slice(at) : [];
  };
  const mark = lines.findIndex((l) => WORDS_MARK.test(l));
  if (mark >= 0) {
    const words = [];
    const first = lines[mark].replace(WORDS_MARK, "").trim();
    if (first && sungLine(first)) words.push(first);
    let sloka = false;
    for (let i = mark + 1; i < lines.length && words.length < 40; i++) {
      const line = lines[i];
      if (!line) continue;
      if (SLOKA_MARK.test(line)) {
        sloka = Boolean(title);
        continue;
      }
      if (MEANING_MARK.test(line) || NOTICE.test(line) || !sungLine(line)) break;
      if (sloka && !isTitle(line)) continue;
      sloka = false;
      words.push(line);
    }
    return words;
  }
  if (!title) return [];
  const after = fromTitle(sungFrom(lines, 0));
  if (after.length) return after;
  const end = lines.findIndex((l) => MEANING_MARK.test(l) || NOTICE.test(l));
  const above = [];
  for (let i = end - 1; i >= 0 && above.length < 40; i--) {
    const line = lines[i];
    if (!line) continue;
    if (!sungLine(line)) break;
    above.unshift(line);
  }
  return fromTitle(above);
}

// Words (lines, or text with a line a row) as a set of letter triples of their keys: spelling, spaces and repeats
// ("[ Govinda Madhava ... ]", "(3)") do not count.
function wordGrams(words) {
  const lines = Array.isArray(words) ? words : String(words || "").split(/\r?\n/);
  const grams = new Set();
  for (const line of lines) {
    const key = titleKey(String(line).replace(/\[[^\]]*\]/g, " "));
    for (let i = 0; i + 3 <= key.length; i++) grams.add(key.slice(i, i + 3));
  }
  return grams;
}

const FEWEST_WORDS = 10; // letter triples: fewer, and the words cannot tell anything
const FEWEST_BEYOND = 8; // ... beyond the title's
const WORDS_SAME = 0.85; // the same words
const WORDS_ALIKE = 0.7; // the same bhajan, when the titles are close too
const WORDS_PARTLY = 0.55; // below: other words, another bhajan

// How alike two bhajans' words are beyond the title (0 to 1), or null when the words cannot tell: too few of them,
// or b (the video's) gives only the title's (a description may give the first line alone). titleGrams: the letter
// triples of both titles. When a (the bank's) is (nearly) only its title, the words are compared whole, which says
// something only if the titles are the same (titlesSame): "Om Namah Shivay Om Namah Shivay (3)" is a chant of its
// title, the channel's "Om Namah Shivaya Om Namah Shivaya" goes on "Gangadhara Hara Gowri Vara ...".
function wordsAlike(a, b, titleGrams, titlesSame = true) {
  if (a.size < FEWEST_WORDS || b.size < FEWEST_WORDS) return null;
  let restA = 0;
  let restB = 0;
  let shared = 0;
  let sharedRest = 0;
  for (const g of a) {
    const inTitle = titleGrams.has(g);
    if (!inTitle) restA++;
    if (b.has(g)) {
      shared++;
      if (!inTitle) sharedRest++;
    }
  }
  for (const g of b) if (!titleGrams.has(g)) restB++;
  if (restA >= FEWEST_BEYOND && restB >= FEWEST_BEYOND) return (2 * sharedRest) / (restA + restB);
  if (restA < FEWEST_BEYOND && titlesSame) return (2 * shared) / (a.size + b.size);
  return null;
}

// One title the start of the other ("Anand Se Bolo Jai Baba Jai" and "Anand Se Bolo Jai Baba Jai Prem Se Bolo Jai
// Baba Jai"): one side names the bhajan by its first line, the other by more of it. keysA, keysB: keyInfo lists.
function startsAlike(keysA, keysB) {
  for (const a of keysA) {
    for (const b of keysB) {
      const [short, long] = a.key.length <= b.key.length ? [a, b] : [b, a];
      if (short.key.length < 10) continue;
      if (long.key.startsWith(short.key) || (short.skel.length >= 7 && long.skel.startsWith(short.skel))) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- which video is which bhajan
// The order in which a bhajan's videos are preferred: those whose words are its own; then those whose title alone is
// the same (no words to compare), the same title before a close one; then the channel (Sri Sathya Sai Bhajans first,
// as the user listed them); then the kind on that channel; then the closer words or title; then the more watched.
const EVIDENCE = { words: 0, title: 1, maybe: 2 };

function tier(score) {
  return score >= 0.99 ? 0 : score >= 0.95 ? 1 : 2;
}

function preferred(a, b) {
  return (
    EVIDENCE[a.kind] - EVIDENCE[b.kind] ||
    (a.kind === "title" ? tier(a.score) - tier(b.score) : 0) ||
    a.video.channel - b.video.channel ||
    a.rank - b.rank ||
    (b.words || 0) - (a.words || 0) ||
    b.score - a.score ||
    (b.video.views || 0) - (a.video.views || 0)
  );
}

// How well a candidate fits its video, to give each video to the bhajan(s) it fits best: words before a title alone.
const strength = (c) => (c.kind === "words" ? 2 + c.words : c.score);
// Two bhajans fit one video as well as each other: both have its words (the bank has the bhajan twice, a line apart),
// or the same title and neither has words to compare.
function asWell(c, best) {
  if (c.kind === "words") return best.kind === "words" && (c.words >= WORDS_SAME || c.words >= best.words - 0.05);
  return best.kind === "title" && c.score >= best.score - 0.001;
}

const cut = (title, length = 70) => (title.length > length ? title.slice(0, length - 1) + "…" : title);

// Each bhajan's videos: { bhajan, status: "found" | "maybe" | "none", pick, shown, candidates, closest, otherWords,
// note } (shown: the candidate a MAYBE is about; otherWords: a video of the bhajan's name that sings other words).
// A candidate: { video, rank, score (how alike the titles are), words (how alike the words are, or null), kind }:
// - kind "words": the bhajan's words (WORDS_ALIKE) under a close title (maybeScore), or the same words (WORDS_SAME)
//   under a title that is the start of the other's or begins with it, unless a video of the bhajan's own name sings
//   other words (then the bank's words may be another bhajan's: a MAYBE);
// - kind "title": no words to compare (a side has none), and a title minScore alike;
// - kind "maybe": the same words (WORDS_SAME) under another title (0.6 alike); words partly alike under a close
//   title; or no words and a close title.
// A title minScore alike whose words are another bhajan's is no candidate (the note says so).
// found: the preferred "words" or "title" candidate that no other bhajan fits better; a title alone must not fit
// several bhajans of the bank whose words differ. maybe: candidates, none of them found. none: no candidate.
// bhajans: [{ id, title, lyrics? }]; videos: [{ id, title, channel (index in CHANNELS), seconds, views, live,
// words? (lines, or text with a line a row) }].
function findMatches(bhajans, videos, { minScore = 0.9, maybeScore = 0.8 } = {}) {
  const kept = [];
  for (const video of videos) {
    const sorted = sortVideo(video);
    if (!sorted.ok) continue;
    const parts = videoParts(video.title);
    kept.push({ video, rank: sorted.rank, main: parts.main, keys: parts.keys.map(keyInfo), grams: wordGrams(video.words) });
  }

  // The titles: by key, by skeleton, and by length (a Dice score of maybeScore needs the shorter key to have at
  // least this share of the longer one's letter pairs, so only keys of about the same length are scored).
  const entries = [];
  const byKey = new Map();
  const bySkeleton = new Map();
  for (const item of kept) {
    for (const info of item.keys) {
      const entry = { item, ...info };
      entries.push(entry);
      if (!byKey.has(entry.key)) byKey.set(entry.key, []);
      byKey.get(entry.key).push(entry);
      if (entry.skel.length >= 3) {
        if (!bySkeleton.has(entry.skel)) bySkeleton.set(entry.skel, []);
        bySkeleton.get(entry.skel).push(entry);
      }
    }
  }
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

  // The words: which videos have each letter triple, to find a bhajan's words under any title.
  const holders = new Map();
  kept.forEach((item, index) => {
    if (item.grams.size < FEWEST_WORDS) return;
    for (const g of item.grams) {
      if (!holders.has(g)) holders.set(g, []);
      holders.get(g).push(index);
    }
  });
  const sharedCount = new Int32Array(kept.length);

  const bankGrams = new Map();
  const results = bhajans.map((bhajan) => {
    const ownKeys = bhajanKeys(bhajan.title).map(keyInfo);
    const own = wordGrams(bhajan.lyrics);
    bankGrams.set(bhajan, own);
    const pairs = new Map();
    let closest = null;
    const offer = (item, score) => {
      if (!closest || score > closest.score) closest = { video: item.video, score };
      if (score < maybeScore) return;
      const was = pairs.get(item);
      if (was === undefined || score > was) pairs.set(item, score);
    };
    for (const info of ownKeys) {
      (byKey.get(info.key) || []).forEach((e) => offer(e.item, 1));
      (bySkeleton.get(info.skel) || []).forEach((e) => offer(e.item, similarity(info, e)));
      if (info.key.length < 10) continue;
      for (let i = firstAtLeast(Math.ceil(info.n * ratio)); i < entries.length && entries[i].n * ratio <= info.n; i++) {
        const e = entries[i];
        if (e.key.length >= 10) offer(e.item, dice(info, e));
      }
    }
    // Videos with much of the bhajan's words, whatever their titles.
    if (own.size >= FEWEST_WORDS) {
      const touched = [];
      for (const g of own) {
        for (const index of holders.get(g) || []) {
          if (sharedCount[index] === 0) touched.push(index);
          sharedCount[index]++;
        }
      }
      for (const index of touched) {
        const item = kept[index];
        const alike = (2 * sharedCount[index]) / (own.size + item.grams.size);
        sharedCount[index] = 0;
        if (alike >= 0.4 && !pairs.has(item)) pairs.set(item, bestSimilarity(ownKeys, item.keys));
      }
    }

    const candidates = [];
    let otherWords = null;
    for (const [item, score] of pairs) {
      const words = own.size && item.grams.size ? wordsAlike(own, item.grams, wordGrams([bhajan.title, item.main]), score >= minScore) : null;
      let kind = "";
      let longer = false;
      if (words === null) kind = score >= minScore ? "title" : score >= maybeScore ? "maybe" : "";
      else if (words >= WORDS_ALIKE && score >= maybeScore) kind = "words";
      else if (words >= WORDS_SAME && startsAlike(ownKeys, item.keys)) [kind, longer] = ["words", true];
      else if (words >= WORDS_SAME && score >= 0.6) kind = "maybe";
      else if (words >= WORDS_PARTLY && score >= maybeScore) kind = "maybe";
      else if (words < WORDS_PARTLY && score >= minScore && (!otherWords || score > otherWords.score)) otherWords = { video: item.video, score, words };
      if (kind) candidates.push({ video: item.video, rank: item.rank, score, words, kind, longer });
    }
    // A longer or shorter title with the bhajan's words, while a video of its own name sings other words: are the
    // bank's words this bhajan's? Only a MAYBE.
    if (otherWords) for (const c of candidates) if (c.longer) c.kind = "maybe";
    return { bhajan, candidates: candidates.sort(preferred), closest, otherWords };
  });

  // Which bhajan(s) each video fits best.
  const bestFor = new Map();
  for (const r of results) {
    for (const c of r.candidates) {
      if (c.kind === "maybe") continue;
      const was = bestFor.get(c.video.id);
      if (!was || strength(c) > strength(was.c)) bestFor.set(c.video.id, { c, bhajan: r.bhajan });
    }
  }
  const fitters = new Map();
  for (const r of results) {
    for (const c of r.candidates) {
      if (c.kind === "maybe" || !asWell(c, bestFor.get(c.video.id).c)) continue;
      if (!fitters.has(c.video.id)) fitters.set(c.video.id, []);
      fitters.get(c.video.id).push(r.bhajan);
    }
  }
  // A title alone that fits several bhajans of the bank: only if their words are the same (the bank has it twice).
  const sameWords = (a, b) => {
    const alike = wordsAlike(bankGrams.get(a), bankGrams.get(b), wordGrams([a.title, b.title]));
    return alike !== null && alike >= WORDS_ALIKE;
  };
  const undecided = (c) => {
    if (c.kind !== "title") return 0;
    const all = fitters.get(c.video.id);
    return all.length > 1 && !all.every((b) => sameWords(all[0], b)) ? all.length : 0;
  };

  for (const r of results) {
    const sure = r.candidates.filter((c) => c.kind !== "maybe" && asWell(c, bestFor.get(c.video.id).c));
    const pick = sure.find((c) => !undecided(c)) || null;
    r.pick = pick;
    r.note = "";
    r.shown = pick;
    if (pick) r.status = "found";
    else if (r.candidates.length) {
      r.status = "maybe";
      const first = r.candidates[0];
      r.shown = sure.length ? sure[0] : first;
      if (sure.length) r.note = "the bank has " + undecided(sure[0]) + " bhajans of this name, and the video gives no words to tell which";
      else if (first.kind !== "maybe") {
        const taken = bestFor.get(first.video.id).bhajan;
        r.note = "its video fits #" + taken.id + " " + taken.title + " better";
      } else if (first.words !== null && first.score < maybeScore) r.note = "the same words, under another title";
      else if (first.words !== null) r.note = "the words are partly alike (" + Math.round(first.words * 100) + "%)";
      else r.note = "a close title, not the same";
      // A video called by this bhajan's name with other words, while another has its words: are the bank's right?
      if (r.otherWords && first.words !== null) r.note += '; a video of this name sings other words ("' + cut(r.otherWords.video.title) + '")';
    } else {
      r.status = "none";
      if (r.otherWords) r.note = 'a video of this name sings other words ("' + cut(r.otherWords.video.title) + '")';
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
  wordsOfDescription,
  wordGrams,
  wordsAlike,
  findMatches
};
