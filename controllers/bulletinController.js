// ============================================================
// Bulletin Controller — Bhajan Planner
// Admin CRUD and user-facing bulletin/notice board display
// ============================================================

const Bulletin = require("../models/Bulletin");
const notificationService = require("../services/notificationService");
const { Sequelize } = require("sequelize");
const { sendError, serverFailed } = require("../services/errorResponse");
const i18n = require("../services/i18n");
const bulletinText = require("../services/bulletinText");
const notificationTexts = require("../services/notificationTexts");
const { linkify } = require("../services/textLinks");

// The reader's language (the page's translator; English where the language middleware has not run).
const readerLang = (res) => (res.locals.i18n && res.locals.i18n.lang) || i18n.DEFAULT_LOCALE;

// ── Sanitize content to prevent XSS ──────────────────────────
function sanitizeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// ── Format content for display (preserve line breaks) ────────
// Web links, e-mail addresses and phone numbers in the words are tappable (release plan S7c): services/textLinks.js
// escapes everything else with the same escape.
function formatContent(content) {
  if (!content) return "";
  return linkify(content, sanitizeHtml).replace(/\n/g, "<br>");
}

// Category labels and styling: the icon and colour (a deity tone) the redesign shows (Home, the bulletins pages), the
// colour the admin pages use until R4.
const CATEGORY_INFO = {
  update: { label: "Samiti Update", icon: "megaphone", tone: "sai", color: "#0284c7" },
  event: { label: "Event", icon: "calendar", tone: "devi", color: "#ea580c" },
  announcement: { label: "Announcement", icon: "megaphone", tone: "krishna", color: "#4f46e5" },
  bhajan_info: { label: "Bhajan Info", icon: "book", tone: "shiva", color: "#16a34a" }
};

// The "bulletin published" notification: its title and the start of its words, in each reader's language where the
// coordinators wrote it (multilingual module L7/L8), else the English.
function bulletinNotice(bulletin) {
  return {
    type: "bulletin_published",
    link: `/bulletins/${bulletin.id}`,
    eventKey: `bulletin_published:${bulletin.id}`,
    texts: notificationTexts.inEveryLanguage((tr) => {
      const own = bulletinText.inLanguage(bulletin, tr.lang);
      const words = own.content || "";
      return { title: "📢 " + own.title, body: words.substring(0, 150) + (words.length > 150 ? "..." : "") };
    })
  };
}

// ── Public: List published bulletins ─────────────────────────
exports.listBulletins = async (req, res) => {
  try {
    const now = new Date();
    const bulletins = await Bulletin.findAll({
      where: {
        status: "published",
        [Sequelize.Op.or]: [{ expires_at: null }, { expires_at: { [Sequelize.Op.gt]: now } }]
      },
      order: [
        ["is_pinned", "DESC"],
        ["published_at", "DESC"]
      ]
    });

    const lang = readerLang(res);
    res.render("bulletins", {
      bulletins,
      // Each bulletin's title and words in the reader's language, the English where none was written (L7).
      textOf: (b) => bulletinText.inLanguage(b, lang),
      CATEGORY_INFO,
      formatContent,
      pageTitle: (res.locals.i18n || i18n.translator(i18n.DEFAULT_LOCALE)).t("common.nav.bulletins")
    });
  } catch (error) {
    serverFailed(req, res, error, "load the bulletins");
  }
};

// ── Public: Bulletin detail page ─────────────────────────────
exports.bulletinDetail = async (req, res) => {
  try {
    const bulletin = await Bulletin.findByPk(req.params.id);
    if (!bulletin || bulletin.status !== "published") {
      return res.status(404).render("not-found", {
        pageTitle: i18n.say(req, "srv.news.notFound"),
        message: i18n.say(req, "srv.news.gone"),
        nextUrl: "/bulletins",
        nextLabel: i18n.say(req, "news.all"),
        pageCSS: null
      });
    }

    const text = bulletinText.inLanguage(bulletin, readerLang(res));
    res.render("bulletin-detail", {
      bulletin,
      text,
      CATEGORY_INFO,
      formatContent,
      pageTitle: text.title
    });
  } catch (error) {
    serverFailed(req, res, error, "load this bulletin");
  }
};

// ── Admin: List all bulletins ────────────────────────────────
exports.adminListBulletins = async (req, res) => {
  try {
    const bulletins = await Bulletin.findAll({
      order: [
        ["is_pinned", "DESC"],
        ["created_at", "DESC"]
      ]
    });

    res.render("admin-bulletins", {
      bulletins,
      languagesOf: bulletinText.languagesOf,
      CATEGORY_INFO,
      page: "bulletins",
      pageTitle: "Bulletins"
    });
  } catch (error) {
    serverFailed(req, res, error, "load the bulletins");
  }
};

// ── Admin: New bulletin form ─────────────────────────────────
exports.adminNewBulletin = (req, res) => {
  res.render("admin-bulletin-form", {
    bulletin: null,
    translations: {},
    CATEGORY_INFO,
    page: "bulletins",
    pageTitle: "A new bulletin"
  });
};

// ── Admin: Create bulletin ───────────────────────────────────
exports.adminCreateBulletin = async (req, res) => {
  try {
    const { title, content, category, status, is_pinned, expires_at, send_notification } = req.body;
    const adminId = req.session.adminUserId || null;
    const cleanTitle = String(title || "").trim();

    const publishedAt = status === "published" ? new Date() : null;

    const bulletin = await Bulletin.create({
      title: cleanTitle,
      content,
      category: category || "announcement",
      status: status || "draft",
      is_pinned: is_pinned === "on" || is_pinned === true,
      published_at: publishedAt,
      expires_at: expires_at || null,
      admin_id: adminId,
      translations: bulletinText.fromForm(req.body) || null
    });

    // Send notification if requested and bulletin is published
    if (send_notification === "on" && status === "published") {
      await notificationService.createAndBroadcast(bulletinNotice(bulletin));
    }

    res.redirect("/admin/bulletins");
  } catch (error) {
    serverFailed(req, res, error, "publish the bulletin");
  }
};

// ── Admin: Edit bulletin form ────────────────────────────────
exports.adminEditBulletin = async (req, res) => {
  try {
    const bulletin = await Bulletin.findByPk(req.params.id);
    if (!bulletin) return sendError(req, res, 404, { title: "Bulletin not found", message: "This bulletin does not exist or was deleted." });

    res.render("admin-bulletin-form", {
      bulletin,
      translations: bulletinText.translationsOf(bulletin),
      CATEGORY_INFO,
      page: "bulletins",
      pageTitle: "Edit the bulletin"
    });
  } catch (error) {
    serverFailed(req, res, error, "open the bulletin for editing");
  }
};

// ── Admin: Update bulletin ───────────────────────────────────
exports.adminUpdateBulletin = async (req, res) => {
  try {
    const bulletin = await Bulletin.findByPk(req.params.id);
    if (!bulletin) return sendError(req, res, 404, { title: "Bulletin not found", message: "This bulletin does not exist or was deleted." });

    const { title, content, category, status, is_pinned, expires_at, send_notification } = req.body;
    const cleanTitle = String(title || "").trim();

    const wasPublished = bulletin.status === "published";
    const nowPublished = status === "published";
    const publishedAt = !wasPublished && nowPublished ? new Date() : bulletin.published_at;
    // The Hindi and Gujarati text; a form without those fields (an older page) keeps what is stored.
    const translations = bulletinText.fromForm(req.body);

    await bulletin.update({
      title: cleanTitle,
      content,
      category: category || bulletin.category,
      status: status || bulletin.status,
      is_pinned: is_pinned === "on" || is_pinned === true,
      published_at: publishedAt,
      expires_at: expires_at || null,
      ...(translations === undefined ? {} : { translations })
    });

    // Send notification only when first publishing with notification checkbox
    if (send_notification === "on" && !wasPublished && nowPublished) {
      await notificationService.createAndBroadcast(bulletinNotice(bulletin));
    }

    res.redirect("/admin/bulletins");
  } catch (error) {
    serverFailed(req, res, error, "save the bulletin");
  }
};

// ── Admin: Delete/archive bulletin ───────────────────────────
exports.adminDeleteBulletin = async (req, res) => {
  try {
    const bulletin = await Bulletin.findByPk(req.params.id);
    if (bulletin) {
      await bulletin.update({ status: "archived" });
    }
    res.redirect("/admin/bulletins");
  } catch (error) {
    serverFailed(req, res, error, "delete the bulletin");
  }
};

// ── Admin: Toggle pin ────────────────────────────────────────
exports.togglePin = async (req, res) => {
  try {
    const bulletin = await Bulletin.findByPk(req.params.id);
    if (!bulletin) return res.status(404).json({ error: "Not found" });
    await bulletin.update({ is_pinned: !bulletin.is_pinned });
    res.json({ success: true, is_pinned: bulletin.is_pinned });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// ── Admin: Toggle publish/unpublish ──────────────────────────
exports.togglePublish = async (req, res) => {
  try {
    const bulletin = await Bulletin.findByPk(req.params.id);
    if (!bulletin) return res.status(404).json({ error: "Not found" });

    const newStatus = bulletin.status === "published" ? "draft" : "published";
    const publishedAt =
      newStatus === "published" && !bulletin.published_at ? new Date() : bulletin.published_at;

    await bulletin.update({ status: newStatus, published_at: publishedAt });
    res.json({ success: true, status: newStatus });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// ── Helper: Get latest bulletins for home page ───────────────
exports.getLatestBulletins = async (limit = 5) => {
  const now = new Date();
  return Bulletin.findAll({
    where: {
      status: "published",
      [Sequelize.Op.or]: [{ expires_at: null }, { expires_at: { [Sequelize.Op.gt]: now } }]
    },
    order: [
      ["is_pinned", "DESC"],
      ["published_at", "DESC"]
    ],
    limit
  });
};

// Export for use in other controllers
exports.CATEGORY_INFO = CATEGORY_INFO;
exports.formatContent = formatContent;
exports.sanitizeHtml = sanitizeHtml;
