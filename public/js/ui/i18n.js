/* The app's languages (multilingual module, L0): English, Hindi and Gujarati.

   One file for both sides. On the server, services/i18n.js requires it; in the browser it reads the page's
   messages, which /i18n/<lang>.js put in window.BP_I18N before this file runs, and becomes window.BPI18n:

     BPI18n.t("js.songbook.empty")                   a phrase in the page's language
     BPI18n.t("js.mark.count", { count: 3 })          {count} filled in; keys "<key>.one" / "<key>.other" pick the
                                                      plural form the language uses for the number
     BPI18n.date("2026-12-05", "long")                a date in the language (styles: DATE_STYLES)
     BPI18n.deity("Rama, Krishna")                    deity and raag names, each part translated (term.deity.*)
     BPI18n.lang                                      "en" | "hi" | "gu"

   A phrase missing in Hindi or Gujarati falls back to English (the server sends the English text in its place),
   and a key missing everywhere shows as the key itself, which the tests look for. Phrases are plain text: the
   pages put them in with textContent, never as HTML. A sentence with a bold part or a link keeps them as marks,
   so a translator moves them with the words: **bold** and [link text](name), turned into HTML only by
   rich(key, params, links), after everything else is escaped; a link goes only to an address the code gives
   for its name (links.name). */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.BPI18n = api.fromPage(root);
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var LOCALES = ["en", "hi", "gu"];
  var DEFAULT_LOCALE = "en";
  // English keeps the British forms the app always used ("Saturday, 5 December 2026"); digits stay 0-9 everywhere.
  var TAGS = { en: "en-GB", hi: "hi-IN", gu: "gu-IN" };
  // Each language's own name, as the switch shows it.
  var NAMES = { en: "English", hi: "हिन्दी", gu: "ગુજરાતી" };
  var APP_TIMEZONE = "Asia/Kolkata";

  var DATE_STYLES = {
    long: { weekday: "long", day: "numeric", month: "long", year: "numeric" },
    full: { day: "numeric", month: "long", year: "numeric" },
    medium: { day: "numeric", month: "short", year: "numeric" },
    weekdayDayMonth: { weekday: "long", day: "numeric", month: "long" },
    weekdayShortDayMonth: { weekday: "short", day: "numeric", month: "short" },
    weekdayShortDayMonthYear: { weekday: "short", day: "numeric", month: "short", year: "numeric" },
    dayMonth: { day: "numeric", month: "long" },
    dayMonthShort: { day: "numeric", month: "short" },
    monthYear: { month: "long", year: "numeric" },
    month: { month: "long" },
    monthShort: { month: "short" },
    weekday: { weekday: "long" },
    weekdayShort: { weekday: "short" },
    time: { hour: "numeric", minute: "2-digit", hour12: true },
    dateTime: { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true }
  };

  var DAY_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

  function isLocale(value) {
    return LOCALES.indexOf(value) !== -1;
  }

  function normalizeLocale(value) {
    var v = String(value || "")
      .trim()
      .toLowerCase()
      .split(/[-_]/)[0];
    return isLocale(v) ? v : null;
  }

  // "{name}" -> params.name. A placeholder with no value is left as it is, so a missing value shows.
  function interpolate(text, params) {
    var s = String(text);
    if (!params) return s;
    return s.replace(/\{([a-zA-Z0-9_]+)\}/g, function (whole, name) {
      return Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined && params[name] !== null
        ? String(params[name])
        : whole;
    });
  }

  // The placeholders a phrase uses, sorted: every language must use the same ones (tests, the admin editor).
  function placeholders(text) {
    var found = {};
    String(text || "").replace(/\{([a-zA-Z0-9_]+)\}/g, function (whole, name) {
      found[name] = true;
      return whole;
    });
    return Object.keys(found).sort();
  }

  // A term's key part: "Rama" -> "rama", "Sarva Dharma" -> "sarvadharma", "Yaman Kalyan" -> "yamankalyan".
  function termKey(name) {
    return String(name || "")
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // Escaped text with its marks as HTML: **bold** -> <strong>, [words](name) -> a link to links[name] (or just the
  // words when the code gave no address for that name).
  function richHtml(text, links) {
    var html = escapeHtml(text);
    html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    html = html.replace(/\[([^\]]+)\]\(([a-zA-Z0-9_]+)\)/g, function (whole, words, name) {
      var href = links && Object.prototype.hasOwnProperty.call(links, name) ? links[name] : null;
      return href ? '<a href="' + escapeHtml(href) + '">' + words + "</a>" : words;
    });
    return html;
  }

  // The words of a phrase without its marks (for a label or a title).
  function plainText(text) {
    return String(text)
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\[([^\]]+)\]\(([a-zA-Z0-9_]+)\)/g, "$1");
  }

  function pluralRules(tag) {
    try {
      return new Intl.PluralRules(tag);
    } catch (_) {
      return null;
    }
  }

  function toDate(value) {
    if (value instanceof Date) return { date: value, dayOnly: false };
    if (typeof value === "number") return { date: new Date(value), dayOnly: false };
    var s = String(value || "");
    var m = DAY_ONLY.exec(s);
    // A calendar day ("2026-12-05") is the same day everywhere: read and shown in UTC, never shifted.
    if (m) return { date: new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12)), dayOnly: true };
    return { date: new Date(s), dayOnly: false };
  }

  function createTranslator(lang, messages, options) {
    var locale = normalizeLocale(lang) || DEFAULT_LOCALE;
    var table = messages || {};
    var opts = options || {};
    var timeZone = opts.timeZone || APP_TIMEZONE;
    var tag = TAGS[locale];
    var rules = pluralRules(tag);
    var formatters = {};

    function lookup(key) {
      return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
    }

    function has(key) {
      return lookup(key) !== undefined || lookup(key + ".other") !== undefined;
    }

    function t(key, params) {
      var k = String(key);
      var text = lookup(k);
      if (text === undefined && params && typeof params.count === "number") {
        var form = rules ? rules.select(params.count) : params.count === 1 ? "one" : "other";
        text = lookup(k + "." + form);
        if (text === undefined) text = lookup(k + ".other");
      }
      if (text === undefined) return k;
      return interpolate(text, params);
    }

    // A phrase with **bold** and [links](name) as HTML, everything else escaped. A value filled in loses any marks
    // of its own first, so a name cannot make a link.
    function rich(key, params, links) {
      var safe = {};
      if (params) for (var p in params) if (Object.prototype.hasOwnProperty.call(params, p)) safe[p] = plainText(params[p]);
      return richHtml(t(key, safe), links);
    }

    function formatter(style, dayOnly) {
      var id = style + (dayOnly ? "|day" : "|time");
      if (!formatters[id]) {
        var base = DATE_STYLES[style] || DATE_STYLES.medium;
        var o = {};
        for (var p in base) o[p] = base[p];
        o.timeZone = dayOnly ? "UTC" : timeZone;
        o.numberingSystem = "latn";
        formatters[id] = new Intl.DateTimeFormat(tag, o);
      }
      return formatters[id];
    }

    function date(value, style) {
      if (value === null || value === undefined || value === "") return "";
      var d = toDate(value);
      if (isNaN(d.date.getTime())) return "";
      // The app writes the time "7:30 PM" in every language (en-GB and Hindi would say "pm").
      return formatter(style || "medium", d.dayOnly)
        .format(d.date)
        .replace(/\b(am|pm)\b/gi, function (p) {
          return p.toUpperCase();
        });
    }

    // A place in a list: 1st, 2nd / 1ला, 2रा / 1લું, 2જું.
    function ordinal(n) {
      var k = Math.floor(Number(n));
      if (!isFinite(k)) return String(n);
      if (locale === "hi") return k + ({ 1: "ला", 2: "रा", 3: "रा", 4: "था", 6: "ठा" }[k] || "वाँ");
      if (locale === "gu") return k + ({ 1: "લું", 2: "જું", 3: "જું", 4: "થું", 6: "ઠ્ઠું" }[k] || "મું");
      var v = k % 100;
      var suffix = ["th", "st", "nd", "rd"];
      return k + (suffix[(v - 20) % 10] || suffix[v] || suffix[0]);
    }

    function number(value) {
      return new Intl.NumberFormat(tag, { numberingSystem: "latn" }).format(value);
    }

    function termWord(kind, name) {
      var text = lookup("term." + kind + "." + termKey(name));
      return text === undefined ? name : text;
    }

    // A raag's name is made of names: "mishra kalyani / yaman" -> Mishra + Kalyani + " / " + Yaman, each through
    // term.raag.*. The whole name is looked up first (a term for it wins); "~" (close to the raag) stays in front.
    function raagName(name) {
      var m = /^~\s*(.+)$/.exec(name);
      if (m) return "~ " + raagName(m[1]);
      if (lookup("term.raag." + termKey(name)) !== undefined) return termWord("raag", name);
      m = /^(major|minor)\s*\((.+)\)$/i.exec(name);
      if (m) return termWord("raag", m[1]) + " (" + raagName(m[2].trim()) + ")";
      if (name.indexOf("/") !== -1) {
        return name
          .split("/")
          .map(function (half) {
            return half.trim();
          })
          .filter(Boolean)
          .map(raagName)
          .join(" / ");
      }
      m = /^(mishra)\s+(.+)$/i.exec(name);
      if (m) return termWord("raag", m[1]) + " " + raagName(m[2]);
      return name;
    }

    // Names: "Rama, Krishna" -> each part through term.<kind>.<key>; an unknown part stays as written.
    function term(kind, value) {
      var raw = String(value === undefined || value === null ? "" : value);
      if (!raw.trim()) return raw;
      return raw
        .split(",")
        .map(function (part) {
          var name = part.trim();
          if (!name) return name;
          return kind === "raag" ? raagName(name) : termWord(kind, name);
        })
        .filter(Boolean)
        .join(", ");
    }

    return {
      lang: locale,
      tag: tag,
      name: NAMES[locale],
      t: t,
      rich: rich,
      plain: function (key, params) {
        return plainText(t(key, params));
      },
      has: has,
      date: date,
      ordinal: ordinal,
      number: number,
      deity: function (value) {
        return term("deity", value);
      },
      raag: function (value) {
        return term("raag", value);
      },
      term: term
    };
  }

  // In the browser: the page's language and messages (window.BP_I18N, from /i18n/<lang>.js).
  // A word as the Songbook's search compares it (multilingual module L9): Gujarati letters as their Devanagari (the
  // two scripts are laid out alike), a nasal before a consonant as an anusvara, a candrabindu as an anusvara, no
  // nukta, lower case. So "गोविन्द", "गोविंद" and "ગોવિંદ" are one word; Roman letters stay as they are.
  function searchKey(text) {
    var s = String(text == null ? "" : text).toLowerCase();
    var out = "";
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      out += c >= 0x0a81 && c <= 0x0af0 ? String.fromCharCode(c - 0x180) : s.charAt(i);
    }
    return out
      .replace(/[\u0919\u091e\u0923\u0928\u092e]\u094d(?=[\u0915-\u0939])/g, "\u0902")
      .replace(/\u0901/g, "\u0902")
      .replace(/\u093c/g, "");
  }

  function fromPage(root) {
    var data = (root && root.BP_I18N) || {};
    var tr = createTranslator(data.lang, data.messages, { timeZone: data.timeZone });
    tr.LOCALES = LOCALES;
    tr.NAMES = NAMES;
    tr.DATE_STYLES = DATE_STYLES;
    tr.termKey = termKey;
    tr.interpolate = interpolate;
    tr.escapeHtml = escapeHtml;
    tr.searchKey = searchKey;
    return tr;
  }

  return {
    LOCALES: LOCALES,
    DEFAULT_LOCALE: DEFAULT_LOCALE,
    TAGS: TAGS,
    NAMES: NAMES,
    DATE_STYLES: DATE_STYLES,
    isLocale: isLocale,
    normalizeLocale: normalizeLocale,
    interpolate: interpolate,
    placeholders: placeholders,
    termKey: termKey,
    escapeHtml: escapeHtml,
    richHtml: richHtml,
    plainText: plainText,
    searchKey: searchKey,
    createTranslator: createTranslator,
    fromPage: fromPage
  };
});
