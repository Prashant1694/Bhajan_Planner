"use strict";
// A bhajan's recording (2026-12-02): an admin pastes one link per bhajan in the Songbook editor, and the bhajan's page
// plays it without leaving the app.
// - A YouTube video, in any form YouTube shares it (youtu.be, watch, shorts, live, embed, music.youtube.com), with a
//   start time (t= or start=) and an end time (end=) when one video holds more than this bhajan: YouTube's own
//   player, from youtube-nocookie.com, loaded only when the singer taps play. YouTube's rules (read 2026-12-01): its
//   player stays visible, at least 200 x 200 px, with nothing over it; no audio-only or background play; nothing
//   kept for offline.
// - A sound file on the web (https, .mp3 .m4a .aac .ogg .oga .opus .wav .flac): the browser's own audio player.
// - Any other https page (a Media Centre page, a playlist): a button that opens it in a new tab.
// The link is stored in one tidy form (canonical): a YouTube video as https://youtu.be/<id> with its times and
// without the share-tracking parameters; any other link as the browser reads it.

const MAX_LENGTH = 500;
const MAX_SECONDS = 24 * 3600;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set(["youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com"]);
const SOUND_FILE = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;

// "90", "90s", "1m30s", "1h2m3s" or "1:30" -> seconds; anything else (or past a day) -> 0.
function seconds(value) {
  const s = String(value == null ? "" : value).trim().toLowerCase();
  let n = 0;
  if (/^\d+s?$/.test(s)) n = parseInt(s, 10);
  else {
    const hms = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
    const clock = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
    if (hms && (hms[1] || hms[2] || hms[3])) n = (+hms[1] || 0) * 3600 + (+hms[2] || 0) * 60 + (+hms[3] || 0);
    else if (clock) n = (+clock[1] || 0) * 3600 + +clock[2] * 60 + +clock[3];
  }
  return Number.isFinite(n) && n > 0 && n <= MAX_SECONDS ? n : 0;
}

// The link as a URL: https only, no user name or password, a real host name. A link pasted without its
// "https://" (youtu.be/..., www.youtube.com/...) gets it.
function toUrl(raw) {
  let s = String(raw == null ? "" : raw).trim();
  if (!s || s.length > MAX_LENGTH || /\s/.test(s)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "https://" + s;
  let url;
  try {
    url = new URL(s);
  } catch (_) {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || !/\.[a-z]{2,}$/i.test(url.hostname)) return null;
  return url;
}

function youtubeId(url, host) {
  const parts = url.pathname.split("/").filter(Boolean);
  if (host === "youtu.be") return parts[0] || "";
  if (url.pathname === "/watch") return url.searchParams.get("v") || "";
  if (["shorts", "live", "embed", "v", "e"].includes(parts[0])) return parts[1] || "";
  return "";
}

// 90 -> "1:30", 3725 -> "1:02:05".
function clock(total) {
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/**
 * What a recording link is and how the bhajan's page plays it, or null when it is not a usable link.
 * youtube: { kind, id, start, end, canonical, href (YouTube's page), embed (the player), thumb (its picture), from
 *          (the start as 1:30, or ""), source }
 * audio:   { kind, canonical, src, source (the host) }
 * link:    { kind, canonical, href, source (the host) }
 */
function parseRecording(raw) {
  const url = toUrl(raw);
  if (!url) return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtu.be" || YOUTUBE_HOSTS.has(host)) {
    const id = youtubeId(url, host);
    if (VIDEO_ID.test(id)) {
      const fromHash = (url.hash.match(/[#&]t=([^&]+)/) || [])[1];
      const start = seconds(url.searchParams.get("t") || url.searchParams.get("start") || fromHash);
      let end = seconds(url.searchParams.get("end"));
      if (end && end <= start) end = 0;
      const times = [start ? `t=${start}` : "", end ? `end=${end}` : ""].filter(Boolean).join("&");
      const player = ["autoplay=1", "playsinline=1", "rel=0", start ? `start=${start}` : "", end ? `end=${end}` : ""];
      return {
        kind: "youtube",
        id,
        start,
        end,
        canonical: `https://youtu.be/${id}${times ? "?" + times : ""}`,
        href: `https://www.youtube.com/watch?v=${id}${start ? `&t=${start}s` : ""}`,
        embed: `https://www.youtube-nocookie.com/embed/${id}?${player.filter(Boolean).join("&")}`,
        thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
        from: start ? clock(start) : "",
        source: "YouTube"
      };
    }
  }
  const canonical = url.href;
  if (canonical.length > MAX_LENGTH) return null;
  if (SOUND_FILE.test(url.pathname)) return { kind: "audio", canonical, src: canonical, source: host };
  return { kind: "link", canonical, href: canonical, source: host };
}

module.exports = { parseRecording, seconds, clock, MAX_LENGTH };
