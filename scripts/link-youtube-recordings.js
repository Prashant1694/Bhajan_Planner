#!/usr/bin/env node
"use strict";
/* Links the bank's bhajans to their videos on two YouTube channels (2026-12-02). The user asked for "a script that i
   can run, so the script finds the bhajan title in bank and search it up on youtube for bhajan videos only videos
   from 2 channels are allowed. 1. Sathya Sai Bhajans 2. Prasanthi Mandir Live the script must log each step on
   console/terminal so i know which bhajan's match was found and which failed, the video for the found bhajans should
   get linked with the bhajan".

   Run by hand (Node 18 or newer; nothing to install):
     node scripts/link-youtube-recordings.js --site https://<the site> --dry-run     finds the videos, links nothing
     node scripts/link-youtube-recordings.js --site https://<the site>               finds them and links them
   It asks for what it needs: a YouTube Data API key (or YOUTUBE_API_KEY) and, to link, the username and password of
   an admin of the site (or BP_ADMIN_USER and BP_ADMIN_PASS). --help lists the options.

   The steps, each said on the terminal:
   1. the bank: every active bhajan, from the site's public catalogue (a bhajan that has a link keeps it), with its
      words from the catalogue file beside this script (master_bhajans.json; the site's catalogue has no words);
   2. signing in to the site as an admin (not in a dry run), so a wrong password stops it before anything else;
   3. the two channels' videos, all of them, from their upload lists (YouTube Data API: about 2 of the key's 10,000
      daily units for 50 videos, where one search would take 100), with the words each description gives, kept for
      a day so another run reads none again;
   4. the single bhajans among them: no Shorts, live sessions, collections ("Vol", "Medley", "10 Popular ..."),
      instrumentals, talks or stotrams;
   5. each bhajan: FOUND (and LINKED) with the video, how close its title is and how alike its words are, MAYBE (a
      close title whose words differ in part, the same words under another title, or a video that fits another
      bhajan better: not linked, check it by hand), NOT FOUND (with the closest title, or a video of that name that
      sings other words), or SKIPPED (it has a link). Titles are compared as they sound, then the words decide
      (scripts/youtube-recordings/match.js): one first line can begin different bhajans. Linking sets the link alone
      (POST /api/admin/master-bhajans/:id/recording): the bhajan is not marked as corrected, and a link given in
      between is kept.
   At the end, the counts, and a CSV of every bhajan's result. */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { CHANNELS, parseDuration, sortVideo, findMatches, wordsOfDescription, similarityOfTitles } = require("./youtube-recordings/match");

const YOUTUBE_API = "https://www.googleapis.com/youtube/v3";
const AGENT = "BhajanPlanner-recording-linker/1.0";
const CACHE_HOURS = 24;
// The kept list's shape: 3 has each video's description, its words taken out of it at each run (a list kept by an
// older run is read again). A description's first 3,000 characters hold its words.
const CACHE_SHAPE = 3;
const DESCRIPTION_KEPT = 3000;
// The site allows 1,500 writes in 15 minutes from one address: one link every 0.65 s stays under it.
const PAUSE_MS = 650;

const HELP = `Links the bank's bhajans to their videos on YouTube (Sri Sathya Sai Bhajans, then Prasanthi Mandir Live).

  node scripts/link-youtube-recordings.js --site <address> [options]

  --site <address>   the site, e.g. https://bhajanschedular-development.up.railway.app (or BP_SITE)
  --dry-run          find the videos and say what would be linked; sign in to nothing, change nothing
  --overwrite        give a found video also to a bhajan that has a link (it is replaced)
  --min-score <n>    how close a title must be to link it when there are no words to compare, 0.8 to 1
                     (default 0.9; MAYBE is 0.8 and more); with words, a title 0.8 alike and the words decide
  --only <ids>       only these bhajans, e.g. --only 37,383
  --limit <n>        only the first n bhajans that need a link (a short trial)
  --refresh          read the channels' videos again, not the list kept from a run in the last 24 hours
  --out <folder>     where the CSV of results goes (default: ${path.join("<home>", "BhajanPlanner", "youtube-links")})
  --help             this

  It asks for, or reads:
    YOUTUBE_API_KEY    a YouTube Data API v3 key (Google Cloud console: a project, the API turned on, a key)
    BP_ADMIN_USER      an admin's username on the site (not needed for --dry-run)
    BP_ADMIN_PASS      that admin's password
`;

class Stop extends Error {}

function parseArgs(argv) {
  const opts = { dryRun: false, overwrite: false, refresh: false, minScore: 0.9, only: null, limit: 0, out: "", site: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Stop(a + " needs a value (see --help).");
      return v;
    };
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--overwrite") opts.overwrite = true;
    else if (a === "--refresh") opts.refresh = true;
    else if (a === "--site") opts.site = value();
    else if (a === "--out") opts.out = value();
    else if (a === "--min-score") {
      opts.minScore = Number(value());
      if (!(opts.minScore >= 0.8 && opts.minScore <= 1)) throw new Stop("--min-score is a number from 0.8 to 1.");
    } else if (a === "--limit") {
      opts.limit = Number(value());
      if (!Number.isInteger(opts.limit) || opts.limit < 1) throw new Stop("--limit is a whole number, 1 or more.");
    } else if (a === "--only") {
      opts.only = new Set(
        value()
          .split(/[\s,]+/)
          .filter(Boolean)
          .map(Number)
      );
      if ([...opts.only].some((n) => !Number.isInteger(n) || n < 1)) throw new Stop("--only takes bhajan numbers, e.g. --only 37,383.");
    } else throw new Stop("Unknown option " + a + " (see --help).");
  }
  return opts;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (n) => Number(n).toLocaleString("en-US");
const counted = (n, one, many) => count(n) + " " + (n === 1 ? one : many);
const clock = (s) => (s >= 3600 ? Math.floor(s / 3600) + ":" + String(Math.floor((s % 3600) / 60)).padStart(2, "0") : Math.floor(s / 60)) + ":" + String(s % 60).padStart(2, "0");

function painter(on) {
  const paint = (code) => (text) => (on ? "\x1b[" + code + "m" + text + "\x1b[0m" : String(text));
  return { green: paint("32"), red: paint("31"), yellow: paint("33"), grey: paint("90"), bold: paint("1"), cyan: paint("36") };
}

// A question on the terminal; a hidden one shows nothing of what is typed. exact: the answer as typed (a password:
// the site does not trim it either), else without spaces around it.
function ask(question, hidden, exact) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (text) => {
        if (text.includes(question)) process.stdout.write(text);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(exact ? answer.replace(/[\r\n]+$/, "") : answer.trim());
    });
  });
}

async function needed(value, question, hidden, envName, exact = false) {
  if (value) return value;
  if (!process.stdin.isTTY) throw new Stop(envName + " is not set (and there is no terminal to ask on).");
  const answer = await ask(question, hidden, exact);
  if (!answer) throw new Stop("Nothing given for " + envName + ".");
  return answer;
}

// ---------------------------------------------------------------- YouTube
class YouTubeError extends Error {
  constructor(status, reason, message) {
    super(message || "YouTube answered " + status);
    this.status = status;
    this.reason = reason;
  }
}

function explainYouTube(err) {
  const r = err.reason || "";
  if (r === "keyInvalid" || (err.status === 400 && /api key/i.test(err.message))) return "YouTube refused the key: check the YouTube Data API key (YOUTUBE_API_KEY).";
  if (r === "quotaExceeded" || r === "dailyLimitExceeded" || r === "rateLimitExceeded") return "The key's YouTube quota for today is used up. Run again tomorrow (the videos already read are kept for a day).";
  if (r === "accessNotConfigured" || /has not been used|is disabled/i.test(err.message)) return "The YouTube Data API v3 is not turned on for the key's Google Cloud project: turn it on (APIs & Services, Library, YouTube Data API v3, Enable) and run again.";
  if (r === "ipRefererBlocked" || r === "forbidden" || err.status === 403) return "YouTube refused the request (" + (r || err.status) + "): if the key is restricted to websites, allow it for this use (no website restriction; the YouTube Data API v3 allowed). " + err.message;
  return "YouTube answered " + err.status + (r ? " (" + r + ")" : "") + ": " + err.message;
}

async function youtube(ctx, endpoint, params) {
  const url = new URL(ctx.youtubeApi.replace(/\/+$/, "") + "/" + endpoint);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, String(v)));
  url.searchParams.set("key", ctx.key);
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": AGENT } });
    } catch (e) {
      if (attempt < 4) {
        await sleep(1500 * attempt);
        continue;
      }
      throw new Stop("YouTube could not be reached: " + e.message);
    }
    const body = await res.json().catch(() => ({}));
    if (res.ok) return body;
    if (res.status >= 500 && attempt < 4) {
      await sleep(1500 * attempt);
      continue;
    }
    const detail = (body.error && body.error.errors && body.error.errors[0]) || {};
    throw new Stop(explainYouTube(new YouTubeError(res.status, detail.reason, (body.error && body.error.message) || "")));
  }
}

const withWords = (videos) => videos.filter((v) => v.words).length;

// Every video of the two channels: { id, title, channel, seconds, views, live, description, words } (words: the
// lines its description gives, a line a row; taken out at each run, so a better reading needs no new list).
async function readVideos(ctx) {
  const videos = await videoList(ctx);
  for (const v of videos) v.words = wordsOfDescription(v.description, v.title).join("\n");
  ctx.log("  " + count(withWords(videos)) + " of them give their words");
  return videos;
}

// The channels' videos as YouTube gives them, kept for a day.
async function videoList(ctx) {
  const { log, c } = ctx;
  const cacheFile = path.join(ctx.cacheDir, "videos.json");
  const ids = CHANNELS.map((ch) => ch.id).join(",");
  if (!ctx.refresh) {
    try {
      const kept = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      const age = Date.now() - Date.parse(kept.read);
      if (kept.shape === CACHE_SHAPE && kept.channels === ids && age >= 0 && age < CACHE_HOURS * 3600 * 1000 && Array.isArray(kept.videos)) {
        CHANNELS.forEach((ch, i) => log("  " + ch.name + ": " + count(kept.videos.filter((v) => v.channel === i).length) + " videos"));
        log(c.grey("  (the list read " + Math.max(1, Math.round(age / 60000)) + " minutes ago, kept in " + cacheFile + "; --refresh reads it again)"));
        return kept.videos;
      }
    } catch (_) {
      // none kept, or unreadable: read the channels
    }
  }
  const info = await youtube(ctx, "channels", { part: "snippet,contentDetails,statistics", id: ids, maxResults: 50 });
  const byId = new Map((info.items || []).map((item) => [item.id, item]));
  const videos = [];
  for (const [index, channel] of CHANNELS.entries()) {
    const item = byId.get(channel.id);
    if (!item || !item.contentDetails || !item.contentDetails.relatedPlaylists) {
      log(c.red("  " + channel.name + " (" + channel.handle + "): YouTube does not show this channel now; its videos are left out."));
      continue;
    }
    const uploads = item.contentDetails.relatedPlaylists.uploads;
    const total = Number(item.statistics && item.statistics.videoCount) || 0;
    log("  " + channel.name + " (" + channel.handle + "): " + count(total) + " videos; reading them");
    let pageToken = "";
    let seen = 0;
    let pages = 0;
    do {
      const page = await youtube(ctx, "playlistItems", { part: "contentDetails", playlistId: uploads, maxResults: 50, ...(pageToken ? { pageToken } : {}) });
      const batch = (page.items || []).map((it) => it.contentDetails && it.contentDetails.videoId).filter(Boolean);
      if (batch.length) {
        const details = await youtube(ctx, "videos", { part: "snippet,contentDetails,statistics", id: batch.join(","), maxResults: 50 });
        for (const v of details.items || []) {
          videos.push({
            id: v.id,
            title: (v.snippet && v.snippet.title) || "",
            channel: index,
            seconds: parseDuration(v.contentDetails && v.contentDetails.duration),
            views: Number(v.statistics && v.statistics.viewCount) || 0,
            live: (v.snippet && v.snippet.liveBroadcastContent) || "none",
            description: String((v.snippet && v.snippet.description) || "").slice(0, DESCRIPTION_KEPT)
          });
        }
      }
      seen += (page.items || []).length;
      pages++;
      if (pages % 10 === 0) log(c.grey("    " + count(seen) + " of " + count(total) + " read"));
      pageToken = page.nextPageToken || "";
    } while (pageToken);
    log("    " + count(videos.filter((v) => v.channel === index).length) + " videos read (private and removed ones are not shown by YouTube)");
  }
  try {
    fs.mkdirSync(ctx.cacheDir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ shape: CACHE_SHAPE, read: new Date().toISOString(), channels: ids, videos }));
  } catch (_) {
    // the list is only not kept for next time
  }
  return videos;
}

// ---------------------------------------------------------------- the site
class Site {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
    this.csrf = "";
  }

  async request(method, pathname, { form, json } = {}) {
    const headers = { "User-Agent": AGENT, Accept: json || form ? "application/json, text/html" : "text/html, application/json" };
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => k + "=" + v).join("; ");
    if (this.csrf && method !== "GET") headers["X-CSRF-Token"] = this.csrf;
    let body;
    if (form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(form).toString();
    } else if (json) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    }
    let res;
    try {
      res = await fetch(this.base + pathname, { method, headers, body, redirect: "manual" });
    } catch (e) {
      throw new Stop("The site " + this.base + " could not be reached: " + e.message);
    }
    for (const cookie of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
      const pair = cookie.split(";")[0];
      const at = pair.indexOf("=");
      if (at < 1) continue;
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (!value || /;\s*max-age=0\b/i.test(cookie) || /expires=thu, 01 jan 1970/i.test(cookie)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }
}

async function readBank(ctx) {
  const res = await ctx.site.request("GET", "/api/master-bhajans/catalog.json?read=" + Date.now());
  const data = res.ok ? await res.json().catch(() => null) : null;
  if (!data || !Array.isArray(data.bhajans)) throw new Stop("The site did not give its catalogue (HTTP " + res.status + "): is " + ctx.site.base + " the Bhajan Planner?");
  return data.bhajans.map((b) => ({ id: Number(b.id), title: String(b.title || ""), link: b.recording_url || "" }));
}

// The bank's words: the site's catalogue gives titles, not words, so they come from the catalogue file beside this
// script (master_bhajans.json), by number, where the title there is the site's (a bhajan added or renamed on the
// site has none). Returns how many have words.
function giveBankWords(bank, file = path.join(__dirname, "..", "master_bhajans.json")) {
  let rows = [];
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    rows = Array.isArray(data) ? data : data.bhajans || [];
  } catch (_) {
    return 0;
  }
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  let given = 0;
  for (const bhajan of bank) {
    const row = byId.get(bhajan.id);
    if (row && row.lyrics && similarityOfTitles(String(row.title || ""), bhajan.title) >= 0.9) {
      bhajan.lyrics = String(row.lyrics);
      given++;
    }
  }
  return given;
}

async function signIn(ctx) {
  const { site } = ctx;
  site.csrf = "";
  let res = await site.request("GET", "/admin-login");
  let html = await res.text();
  const formToken = (html.match(/name="_csrf" value="([^"]+)"/) || [])[1];
  if (!formToken) throw new Stop("The site's sign-in page has no form token (HTTP " + res.status + "): is " + site.base + " the Bhajan Planner?");
  res = await site.request("POST", "/admin-login", { form: { _csrf: formToken, username: ctx.user, password: ctx.pass, next: "/admin" } });
  if (res.status === 401) {
    throw new Stop("The site refused the username or password. Each site has its own admin accounts (the development site, the live site and an app on this computer each keep theirs): check that this one signs in at " + site.base + "/admin-login.");
  }
  if (res.status === 429) throw new Stop("Too many sign-in attempts from this address: the site waits 15 minutes.");
  if (res.status !== 200) throw new Stop("Signing in failed (HTTP " + res.status + ").");
  res = await site.request("GET", "/admin");
  if (res.status !== 200) throw new Stop("Signed in, but the admin page did not open (HTTP " + res.status + "): is the account an admin?");
  html = await res.text();
  const token = (html.match(/<meta name="csrf-token" content="([^"]+)"/) || [])[1];
  if (!token) throw new Stop("The admin page has no form token: is " + site.base + " the Bhajan Planner?");
  site.csrf = token;
  // Does the site take a recording link alone? (A bhajan 0 does not exist: the answer is "Invalid bhajan ID.".)
  res = await site.request("POST", "/api/admin/master-bhajans/0/recording", { json: { recording_url: "" } });
  if (res.status === 404) {
    throw new Stop("This site does not take recording links yet: it needs the update of 2 December 2026 (on the develop branch, the development site). Run against a site that has it.");
  }
  if (res.status === 401 || res.status === 403) throw new Stop("The site did not keep the sign-in (HTTP " + res.status + ").");
  if (res.status !== 400) throw new Stop("The site answered " + res.status + " when asked whether it takes recording links.");
}

// Gives a bhajan its link; { changed, recording_url } from the site.
async function giveLink(ctx, id, link) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await ctx.site.request("POST", "/api/admin/master-bhajans/" + id + "/recording", { json: { recording_url: link, only_if_empty: !ctx.overwrite } });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.success) return body;
    if (res.status === 429) {
      const wait = Math.min(900, Number(res.headers.get("retry-after")) || Number(res.headers.get("ratelimit-reset")) || 60);
      ctx.log(ctx.c.grey("             the site asks for a pause: waiting " + wait + " s"));
      await sleep(wait * 1000);
      continue;
    }
    if ((res.status === 401 || res.status === 403) && attempt === 1) {
      ctx.log(ctx.c.grey("             signing in again"));
      await signIn(ctx);
      continue;
    }
    throw new Error(body.error || "HTTP " + res.status);
  }
  throw new Error("the site kept asking for a pause");
}

// ---------------------------------------------------------------- the list of results
const csvCell = (v) => {
  const s = String(v === undefined || v === null ? "" : v);
  return /[",\r\n]/.test(s) || /^[=+\-@]/.test(s) ? '"' + s.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""') + '"' : s;
};

function openReport(ctx) {
  fs.mkdirSync(ctx.outDir, { recursive: true });
  const now = new Date();
  const two = (n) => String(n).padStart(2, "0");
  const stamp = now.getFullYear() + two(now.getMonth() + 1) + two(now.getDate()) + "-" + two(now.getHours()) + two(now.getMinutes());
  const file = path.join(ctx.outDir, "youtube-links-" + stamp + (ctx.dryRun ? "-dry-run" : "") + ".csv");
  fs.writeFileSync(file, "\uFEFF" + ["bhajan", "title", "result", "video", "channel", "length", "title %", "words %", "link", "note"].join(",") + "\r\n");
  return { file, add: (row) => fs.appendFileSync(file, row.map(csvCell).join(",") + "\r\n") };
}

// ---------------------------------------------------------------- the run
async function run(options) {
  const started = Date.now();
  const log = options.log || ((line) => console.log(line));
  const c = painter(options.color !== undefined ? options.color : Boolean(process.stdout.isTTY) && !process.env.NO_COLOR);
  const site = String(options.site || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s/]+$/i.test(site)) throw new Stop("Give the site's address with --site, e.g. --site https://bhajanschedular-development.up.railway.app");
  const ctx = {
    log,
    c,
    site: new Site(site),
    dryRun: Boolean(options.dryRun),
    overwrite: Boolean(options.overwrite),
    refresh: Boolean(options.refresh),
    youtubeApi: options.youtubeApi || YOUTUBE_API,
    cacheDir: options.cacheDir || path.join(os.tmpdir(), "bhajan-planner-youtube"),
    outDir: options.out || path.join(os.homedir(), "BhajanPlanner", "youtube-links"),
    pause: options.pauseMs === undefined ? PAUSE_MS : options.pauseMs,
    minScore: options.minScore || 0.9
  };

  log(c.bold("Linking the bank's bhajans to their YouTube videos"));
  log("  site:     " + site);
  log("  channels: " + CHANNELS.map((ch) => ch.name).join(", then "));
  log("  mode:     " + (ctx.dryRun ? "dry run (finds the videos, links nothing)" : ctx.overwrite ? "link, and replace links already there" : "link (bhajans that have a link keep it)"));
  log("");

  ctx.key = await needed(options.key || process.env.YOUTUBE_API_KEY, "YouTube Data API key: ", true, "YOUTUBE_API_KEY");
  if (!ctx.dryRun) {
    ctx.user = await needed(options.user || process.env.BP_ADMIN_USER, "Admin username on the site: ", false, "BP_ADMIN_USER");
    ctx.pass = await needed(options.pass || process.env.BP_ADMIN_PASS, "Password: ", true, "BP_ADMIN_PASS", true);
  }

  log(c.bold("Step 1 of 5: the bank"));
  const bank = await readBank(ctx);
  const worded = giveBankWords(bank, options.bankFile);
  const linkedAlready = bank.filter((b) => b.link);
  let todo = bank.filter((b) => (ctx.overwrite || !b.link) && (!options.only || options.only.has(b.id)));
  if (options.only) {
    const missing = [...options.only].filter((id) => !bank.some((b) => b.id === id));
    if (missing.length) log(c.yellow("  not in the bank (or archived): #" + missing.join(", #")));
  }
  if (options.limit) todo = todo.slice(0, options.limit);
  log("  " + counted(bank.length, "active bhajan", "active bhajans") + "; " + count(linkedAlready.length) + (linkedAlready.length === 1 ? " has a link" : " have a link") + (ctx.overwrite ? " (replaced when a video is found)" : " (kept)") + "; " + count(todo.length) + " to look for");
  log("  their words: " + count(worded) + " of " + count(bank.length) + " (from master_bhajans.json beside this script)");
  log("");

  log(c.bold("Step 2 of 5: signing in to the site"));
  if (ctx.dryRun) log("  not needed: a dry run changes nothing");
  else {
    await signIn(ctx);
    log("  signed in as " + ctx.user + "; the site takes recording links");
  }
  log("");

  log(c.bold("Step 3 of 5: the channels' videos, from YouTube"));
  const videos = await readVideos(ctx);
  log("");

  log(c.bold("Step 4 of 5: the single bhajans among them"));
  const reasons = { short: 0, long: 0, live: 0, collection: 0, other: 0 };
  let kept = 0;
  for (const v of videos) {
    const s = sortVideo(v);
    if (s.ok) kept++;
    else reasons[s.reason] = (reasons[s.reason] || 0) + 1;
  }
  log("  " + count(kept) + " bhajan videos kept of " + count(videos.length));
  log(c.grey("  set aside: " + counted(reasons.short, "Short", "Shorts") + ", " + counted(reasons.long, "session or long video", "sessions and long videos") + ", " + counted(reasons.collection, "collection", "collections") + ", " + count(reasons.live) + " live or coming, " + count(reasons.other) + " instrumentals, talks, stotrams and the like"));
  log("");

  log(c.bold("Step 5 of 5: each bhajan's video" + (ctx.dryRun ? " (dry run: nothing is linked)" : "")));
  // Every bhajan takes part in the matching, so a video goes to the bhajan it fits best, even one that has a link.
  const results = new Map(findMatches(bank, videos, { minScore: ctx.minScore }).map((r) => [r.bhajan.id, r]));
  const report = openReport(ctx);
  const totals = { linked: 0, found: 0, byWords: 0, maybe: 0, none: 0, kept: 0, errors: 0 };
  const width = String(todo.length).length;
  const percent = (x) => (x === null || x === undefined ? "" : Math.round(x * 100));
  // '"<video>" (<channel>, <length>; title 100%, words 96% alike)', or '...; title 100% alike; no words to compare)'.
  const describe = (cand) => {
    const words = cand.words === null || cand.words === undefined ? null : cand.words;
    const how = words === null ? "title " + percent(cand.score) + "% alike" + (cand.kind ? "; no words to compare" : "") : "title " + percent(cand.score) + "%, words " + percent(words) + "% alike";
    return '"' + cand.video.title + '" (' + CHANNELS[cand.video.channel].name + ", " + clock(cand.video.seconds) + "; " + how + ")";
  };
  for (const [i, bhajan] of todo.entries()) {
    const r = results.get(bhajan.id);
    log(c.grey("[" + String(i + 1).padStart(width) + "/" + todo.length + "]") + " #" + bhajan.id + " " + bhajan.title);
    const row = (result, cand, link, note) => report.add([bhajan.id, bhajan.title, result, cand ? cand.video.title : "", cand ? CHANNELS[cand.video.channel].name : "", cand ? clock(cand.video.seconds) : "", cand ? percent(cand.score) : "", cand ? percent(cand.words) : "", link || "", note || ""]);
    if (r.status === "found") {
      const link = "https://youtu.be/" + r.pick.video.id;
      if (r.pick.kind === "words") totals.byWords++;
      if (ctx.dryRun) {
        totals.found++;
        log("    " + c.green("FOUND") + "      " + describe(r.pick) + " " + c.cyan(link));
        row("found", r.pick, link, "dry run: not linked");
        continue;
      }
      try {
        const answer = await giveLink(ctx, bhajan.id, link);
        if (answer.changed) {
          totals.linked++;
          log("    " + c.green("FOUND") + "      " + describe(r.pick));
          log("    " + c.green("LINKED") + "     " + c.cyan(answer.recording_url));
          row("linked", r.pick, answer.recording_url);
        } else {
          totals.kept++;
          log("    " + c.green("FOUND") + "      " + describe(r.pick));
          log("    " + c.grey("NOT CHANGED") + " it has a link already: " + answer.recording_url);
          row("kept its link", r.pick, answer.recording_url, "a link was given to it in the meantime");
        }
      } catch (e) {
        if (e instanceof Stop) throw e;
        totals.errors++;
        log("    " + c.green("FOUND") + "      " + describe(r.pick));
        log("    " + c.red("NOT LINKED") + " the site said: " + e.message);
        row("error", r.pick, link, e.message);
      }
      if (ctx.pause) await sleep(ctx.pause);
    } else if (r.status === "maybe") {
      totals.maybe++;
      const cand = r.shown;
      log("    " + c.yellow("MAYBE") + "      " + describe(cand) + " " + c.cyan("https://youtu.be/" + cand.video.id));
      log("               " + c.yellow("not linked: " + r.note + "; check it by hand"));
      row("maybe", cand, "https://youtu.be/" + cand.video.id, r.note);
    } else if (r.otherWords) {
      totals.none++;
      const other = r.otherWords;
      log("    " + c.red("NOT FOUND") + "  a video of this name sings other words: " + describe(other) + " " + c.cyan("https://youtu.be/" + other.video.id));
      row("not found", other, "https://youtu.be/" + other.video.id, "a video of this name sings other words");
    } else {
      totals.none++;
      const near = r.closest && r.closest.score >= 0.7 ? " (closest: " + describe(r.closest) + ")" : "";
      log("    " + c.red("NOT FOUND") + "  no video with this title on the two channels" + near);
      row("not found", null, "", near ? "closest: " + r.closest.video.title + " (" + percent(r.closest.score) + "%)" : "");
    }
  }

  const took = Math.round((Date.now() - started) / 1000);
  log("");
  log(c.bold("Done in " + (took >= 60 ? Math.floor(took / 60) + " min " : "") + (took % 60) + " s."));
  if (ctx.dryRun) log("  " + c.green("FOUND      " + String(totals.found).padStart(5)) + "  (a dry run: run without --dry-run to link them)");
  else log("  " + c.green("LINKED     " + String(totals.linked).padStart(5)));
  const foundAll = ctx.dryRun ? totals.found : totals.linked + totals.kept + totals.errors;
  if (foundAll) log(c.grey("             " + count(totals.byWords) + " found by their words, " + count(foundAll - totals.byWords) + " by the title alone (no words to compare)"));
  log("  " + c.yellow("MAYBE      " + String(totals.maybe).padStart(5)) + "  (not linked: check them in the list)");
  log("  " + c.red("NOT FOUND  " + String(totals.none).padStart(5)));
  if (totals.kept) log("  " + c.grey("NOT CHANGED" + String(totals.kept).padStart(5)) + "  (a link was given to them in the meantime)");
  if (totals.errors) log("  " + c.red("ERRORS     " + String(totals.errors).padStart(5)) + "  (the site refused: see the lines above)");
  log("  " + c.grey("SKIPPED    " + String(ctx.overwrite ? 0 : linkedAlready.filter((b) => !options.only || options.only.has(b.id)).length).padStart(5)) + "  (had a link already)");
  log("  The list of every bhajan's result: " + report.file);
  return { ...totals, report: report.file };
}

module.exports = { run, parseArgs, Stop };

if (require.main === module) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }
  run({ ...opts, site: opts.site || process.env.BP_SITE })
    .then(() => process.exit(0))
    .catch((e) => {
      console.error("");
      console.error(e instanceof Stop ? "Stopped: " + e.message : "Stopped by an error: " + (e && e.stack ? e.stack : e));
      process.exit(1);
    });
}
