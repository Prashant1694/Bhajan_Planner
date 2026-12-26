// The YouTube linking script (2026-12-02): scripts/link-youtube-recordings.js finds each bhajan of the bank among the
// videos of the two channels the user named (Sri Sathya Sai Bhajans, then Prasanthi Mandir Live), says on the terminal
// what it found and what it did not, and gives each found video to its bhajan. Checked here: the matching on real
// titles of the two channels, the site's endpoint for a link alone, the catalogue sync that keeps such links, and the
// whole script against this app and a stand-in for the YouTube Data API.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const request = require("supertest");
const { Op } = require("sequelize");
const { setupTestDb, sequelize } = require("./setup");
const match = require("../scripts/youtube-recordings/match");

process.env.BP_TEST_SHELL = "1";

let app;

function extractCsrf(html) {
  const meta = html.match(/name="csrf-token"\s+content="([^"]+)"/i);
  return meta ? meta[1] : "";
}

async function loginAsAdmin() {
  const agent = request.agent(app);
  const page = await agent.get("/admin-login");
  const res = await agent.post("/admin-login").type("form").send({ username: "regular_admin", password: "AdminPass#12345", _csrf: extractCsrf(page.text) });
  assert.equal(res.status, 200);
  const dash = await agent.get("/admin");
  return { agent, csrf: extractCsrf(dash.text) };
}

test.before(async () => {
  await setupTestDb();
  ({ app } = require("../app"));
});

// ---------------------------------------------------------------- the matching
test("titles are compared as they sound: spaces, long vowels, aspirates, Rama and Ram, Jai and Jaya", () => {
  const same = [
    ["Jaya Sri Ganesha Vighna Nasha Gajanana", "738 - Jaya Sri Ganesha Vighnanasha Gajanana | Sri Sathya Sai Bhajans"],
    ["Anandamaya Bhagawan Hey Premamaya Bhagawan", "2841 - Anandamaya Bhagavan He Premamaya Bhagavan | Centenary Birthday Special Offering"],
    ["Devi Bhavani Ma Jaya Sai Bhavani Ma", "206 - Devi Bhavani Maa Jaya Sai Bhavani Maa | Radio Sai Bhajans"],
    ["Harey Krishna Harey Krishna Krishna Krishna Harey Harey", "Hare Krishna Hare Krishna Krishna Krishna Hare Hare |Prasanthi Mandir Live Bhajans |Sai Kulwant Hall"],
    ["Jai Jai Jai Jai Ganapathi Deva (3)", "22 - Jai Jai Jai Jai Ganapati Deva | Sri Sathya Sai Bhajans"],
    ["Kaali Kaali Maha Kaali Kapalini", "Kali Kali Mahakali Kapalini | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall"],
    ["Vittala  Hari Vittala (3)", "43  - Vitthala Hari Vitthala | Sri Sathya Sai Bhajans"],
    ["Gowri Nandana Gajanana (Hey)", "Hey Gauri Nandana Gajanana | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall"],
    ["Hari Bhajana Bina Sukha Shanti Nahin", "Hari Bhajana Bina Sukha Shanti Nahin - Multi Lingual | Devotional Song | Staff Members of SSSMC"]
  ];
  for (const [bhajan, video] of same) assert.equal(match.similarityOfTitles(bhajan, video), 1, bhajan);
  // The same skeleton (only the letter a differs): Rama and Ram, Shri Rama and Sri Ram.
  assert.equal(match.similarityOfTitles("Sri Ram Jaya Ram Jaya Jaya Ram", "296 - Shri Rama Jaya Rama Jaya Jaya Rama | Radio Sai Bhajans"), 0.99);
  // Close spellings of one bhajan: linked (0.9 and more).
  assert.ok(match.similarityOfTitles("Manasa Bhajorey Guru Charanam", "03 - Manasa Bhajare Guru Charanam | Sri Sathya Sai Bhajans") >= 0.9);
  assert.ok(match.similarityOfTitles("Subah Aur Shyam Bol Hari Naam", "271  - Subah Aur Shaam Bol Hari Nam | Radio Sai Bhajans") >= 0.9);
  // Different bhajans with like words: never linked.
  const different = [
    ["Jaya Jaya Gokula Bala", "Jaya Jaya Gopala Bala | x"],
    ["Om Namah Shivaya", "Om Namah Shivaya Om Namah Shivaya | x"],
    ["Sai Ram Sai Ram", "Sai Shyam Sai Shyam | x"],
    ["Mathuradhipathey Nanda Mukunda", "Mathuradhipate Krishna Mukunda | Prasanthi Mandir Live Bhajans"],
    ["Hari Hari Narayana", "305 - Hari Hari Govinda Narayana | Radio Sai Bhajans"],
    ["Govinda Hare Gopala Hare", "Govinda Hare Gopala Hare Hey Gopi Gopa Bala | x"]
  ];
  for (const [bhajan, video] of different) assert.ok(match.similarityOfTitles(bhajan, video) < 0.9, bhajan);
});

test("only single sung bhajans count: no Shorts, sessions, collections, instrumentals or stotrams", () => {
  const sort = (title, seconds, channel = 0, live = "none") => match.sortVideo({ title, seconds, channel, live });
  assert.deepEqual(sort("738 - Jaya Sri Ganesha Vighnanasha Gajanana | Sri Sathya Sai Bhajans", 250), { ok: true, reason: "", rank: 0 });
  assert.equal(sort("Hari Bol Hari Bol Hari Hari Bol", 59).reason, "short");
  assert.equal(sort("Parthishwara Sri Sai Prabho #centenarycelebrations #shorts", 120).reason, "short");
  assert.equal(sort("Dec 02, 2026 | Morning | Live Vedam, Bhajans & Arati | Prasanthi Nilayam", 6101, 1).reason, "long");
  assert.equal(sort("2852 - Vighneshwara Prarthana Vol - 9 | Must Listen Ganesha Bhajans | Sri Sathya Sai Bhajans", 600).reason, "collection");
  assert.equal(sort("10 Popular Ganesha Bhajans | Soothing Bhajans | Special Video", 800).reason, "collection");
  assert.equal(sort("Shankara Shiva Shankara | Veena & Violin Instrumental | Deepthi Prasad & Durga Prasad", 300, 1).reason, "other");
  assert.equal(sort("Krishnashtakam | Stotram | Sri Krishna Janmashtami 2026 | Prasanthi Bhajan Group", 300, 1).reason, "other");
  assert.equal(sort("Ganesha Pancharatnam Stotram | Sai Youth from Sangareddy District", 300, 1).reason, "other");
  assert.equal(sort("Sai Ram Sai Ram | Live", 300, 1, "live").reason, "live");
  // A bhajan may be called Veena ...: only the labels after the title say "instrumental".
  assert.equal(sort("Veena Pustaka Dharini | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", 300, 1).ok, true);
  // The kinds: the usual rendition, then a special one, then Baba Sings; the mandir's bhajans before others, then
  // devotional songs.
  assert.equal(sort("2686 - Man Mandir Mein Aao Giridhari | Ladies Day Special | Unplugged", 368).rank, 1);
  assert.equal(sort("2844 - Om Sai Ram | Baba Sings | Sri Sathya Sai Bhajans", 300).rank, 2);
  assert.equal(sort("808 - Om Sri Ram Jai Ram Jai Jai Ram | Baba Sings | In His Divine Voice | Sri Sathya Sai Bhajans", 300).rank, 2);
  // "Unplugged" after the name is not part of it, and marks a special rendition.
  assert.equal(sort("335 - Daya Karo Hey Karuna Nidhan Sai Unplugged | Radio Sai Bhajans", 147).rank, 1);
  assert.equal(match.videoParts("335 - Daya Karo Hey Karuna Nidhan Sai Unplugged | Radio Sai Bhajans").main, "Daya Karo Hey Karuna Nidhan Sai");
  assert.equal(match.similarityOfTitles("Daya Karo Hey Karuna Nidhan Sai", "335 - Daya Karo Hey Karuna Nidhan Sai Unplugged | Radio Sai Bhajans"), 1);
  assert.equal(sort("Bhaja Mana Govinda Gopala | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", 169, 1).rank, 0);
  assert.equal(sort("Bho Shambho Shiva Shambho | Master H Sooryanarayanan | Sai Kulwant Hall", 504, 1).rank, 1);
  assert.equal(sort("Maa Jeevanadharama | Devotional Song | Sai Youth from Sangareddy District", 300, 1).rank, 2);
  assert.equal(match.parseDuration("PT1H2M3S"), 3723);
  assert.equal(match.parseDuration("PT59S"), 59);
  assert.equal(match.parseDuration("P0D"), 0);
});

test("each bhajan gets its best video: the same title first, then Sri Sathya Sai Bhajans, then the closer title", () => {
  const v = (id, title, channel, seconds = 240, views = 0) => ({ id, title, channel, seconds, views, live: "none" });
  const videos = [
    v("pmlRadhe001", "Radhe Govinda Krishna Murari | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", 1, 200, 900000),
    v("sssbRadhe01", "377 - Radhe Govinda Krishna Murari | Radio Sai Bhajans", 0, 186, 10),
    v("pmlMathura1", "Mathuradhipate Krishna Mukunda | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", 1),
    v("sssbShiva01", "70 - Shiva Shiva Shivaya Namah Om | Sri Sathya Sai Bhajans", 0),
    v("shortGovind", "Govinda Bolo Gopala Bolo #shorts", 0, 59)
  ];
  const bank = [
    { id: 1101, title: "Radhey Govinda Krishna Murari" },
    { id: 993, title: "Mathuradhipathey Krishna Mukunda" },
    { id: 994, title: "Mathuradhipathey Nanda Mukunda" },
    { id: 2264, title: "Shiva Shiva Shivaya Namah Om" },
    { id: 2758, title: "Shiva Shiva Shivaya Nama Om... Bhava Bhava Bhavaya Nama Om" },
    { id: 1933, title: "Govinda Bolo Gopala Bolo" }
  ];
  const r = new Map(match.findMatches(bank, videos).map((x) => [x.bhajan.id, x]));
  // Both channels have it: Sri Sathya Sai Bhajans first (the user's order), however watched the other is.
  assert.equal(r.get(1101).status, "found");
  assert.equal(r.get(1101).pick.video.id, "sssbRadhe01");
  assert.equal(r.get(993).pick.video.id, "pmlMathura1");
  // A close title of another bhajan: MAYBE, not linked.
  assert.equal(r.get(994).status, "maybe");
  assert.equal(r.get(994).note, "a close title, not the same");
  // A video goes to the bhajan it fits best; the other is told so.
  assert.equal(r.get(2264).pick.video.id, "sssbShiva01");
  assert.equal(r.get(2758).status, "maybe");
  assert.equal(r.get(2758).note, "its video fits #2264 Shiva Shiva Shivaya Namah Om better");
  // Only a Short has it: NOT FOUND (with the closest title for the log).
  assert.equal(r.get(1933).status, "none");
});

// ---------------------------------------------------------------- the words decide
// Descriptions as the two channels write them (2026-12-02), shortened.
const SSSB_DESCRIPTION = "Lyrics:\n\nHari Narayana Hari Narayana \nHari Narayana Sai Narayana\nHari Narayana Hari Narayana \nJaya Hari Narayana Narayana\nJaya Sai Narayana Narayana \n\nMeaning:\n\nVictory and praise be to the Lord who represents the path to the ultimate journey of the soul.";
const PML_DESCRIPTION = "#prasanthimandirbhajans #saibhajans #sathyasaibhajans \n\nLyrics - \nSankata Harana Govinda\nPankaja Charana Govinda\nSathya Sai Deva Govinda\nSaptagiri Vasa Govinda\nGovinda Hari Govinda\n\nRegular Prasanthi Mandir Schedule (IST)\n\nMorning\nVeda Chanting: 8:00 am to  9:00 am\nBhajans: 9:00 am – 9:30 am\n\nFor feedback or any queries, please reach us at listener@sssmediacentre.org";

test("a description's words: after Lyrics, up to Meaning or the channel's notices; or the lines above Meaning", () => {
  assert.deepEqual(match.wordsOfDescription(SSSB_DESCRIPTION), ["Hari Narayana Hari Narayana", "Hari Narayana Sai Narayana", "Hari Narayana Hari Narayana", "Jaya Hari Narayana Narayana", "Jaya Sai Narayana Narayana"]);
  assert.deepEqual(match.wordsOfDescription(PML_DESCRIPTION), ["Sankata Harana Govinda", "Pankaja Charana Govinda", "Sathya Sai Deva Govinda", "Saptagiri Vasa Govinda", "Govinda Hari Govinda"]);
  // An introduction before "Lyrics :" is not sung; nor is a translation.
  const told = "#shiv #sathyasaibhajans\n\nBhagawan chose to descend for the sake of humanity on a Monday morning.\n\nLyrics :\n\n\nShiva Shiva Shiva Shiva Shivaya Namah Om\nHara Hara Hara Hara Haraya Namah Om\n\nMeaning: Chant the names of the Lord.";
  assert.deepEqual(match.wordsOfDescription(told), ["Shiva Shiva Shiva Shiva Shivaya Namah Om", "Hara Hara Hara Hara Haraya Namah Om"]);
  // No "Lyrics" heading (Sri Sathya Sai Bhajans often gives the words right after its tags): taken when they begin
  // with the video's own title.
  const bare = "#srisathyasai #saibaba #bhajans\n\nEshwaramba Priya Nandana\nSai Jaya Jaga Vandana (2) [ Eshwaramba ... ]\nRatnakara Kula Bhooshana\n\nMeaning:\n\nO Lord Sai, You are the beloved son of Mother Eshwaramba.";
  assert.deepEqual(match.wordsOfDescription(bare, "2111 - Eshwaramba Priya Nandana | Sri Sathya Sai Bhajans"), ["Eshwaramba Priya Nandana", "Sai Jaya Jaga Vandana (2) [ Eshwaramba ... ]", "Ratnakara Kula Bhooshana"]);
  assert.deepEqual(match.wordsOfDescription(bare), [], "without the title, words without a heading are not taken");
  const tagged = "#srisathyasai #saibaba #bhajans #music #spiritual #devotional #prasanthibhajangroup\n\nJaya Sri Radhe Jaya Nanda Nandana\nJaya Sri Radhe Jaya Yadu Nandana\nVitthala Jai Vitthala Panduranga Vitthala\nVitthala Hari Vitthala Pandharinatha Vitthala\n\n\nFor feedback or any queries, please reach us at listener@sssmediacentre.org";
  assert.deepEqual(match.wordsOfDescription(tagged, "2820 - Jaya Sri Radhe Jaya Nanda Nandana | Sri Sathya Sai Bhajans"), ["Jaya Sri Radhe Jaya Nanda Nandana", "Jaya Sri Radhe Jaya Yadu Nandana", "Vitthala Jai Vitthala Panduranga Vitthala", "Vitthala Hari Vitthala Pandharinatha Vitthala"]);
  assert.deepEqual(match.wordsOfDescription(tagged, "Sai Mata Partheeshwari | Sri Sathya Sai Bhajans"), [], "lines that do not begin with the video's title are not its words");
  // A concert's note is not words.
  const concert = "#SriSathyaSai #SaiBaba #PrasanthiNilayam\n\nAs a part of their Parthi Yatra program, the Sai Youth (Gents) of Delhi NCR, offered a Devotional Music Program titled \"Swaranjali\"\n\nThis song is a heartfelt offering from that divine morning.\n\nClick on the link below to listen to the full concert:\nhttps://www.youtube.com/live/c2GhtRTcs08\n\nRegular Prasanthi Mandir Schedule (IST)";
  assert.deepEqual(match.wordsOfDescription(concert, "Aao Aao Sainatha | Swaranjali | Devotional Song | Sai Youth (Gents) from Delhi NCR"), []);
  // A sloka sung before the bhajan is not the bhajan's words.
  const sloka = "Lyrics:\n\nSlokam:\nShuklambaradharam Vishnum Sashivarnam Chaturbhujam\nPrasanna Vadanam Dhyayet Sarva Vignopa Shanthaye\nPahi Gajanana Deenavana\nSindura Vadana Srithajana Palana\nAmbika Tanaya Amaradheeshwara\n\nMeaning:";
  assert.deepEqual(match.wordsOfDescription(sloka, "202 - Pahi Gajanana Deenavana | Radio Sai Bhajans"), ["Pahi Gajanana Deenavana", "Sindura Vadana Srithajana Palana", "Ambika Tanaya Amaradheeshwara"]);
  // Nothing sung in it: no words.
  assert.deepEqual(match.wordsOfDescription("Live from Prasanthi Nilayam. For feedback, write to us. https://www.sssmediacentre.org", "Live"), []);
  assert.deepEqual(match.wordsOfDescription(""), []);

  // How alike two bhajans' words are beyond the title: the same bhajan nearly all; another with the same first line
  // little; when one side gives only the title, they cannot tell (null).
  const alike = (a, b, titles) => match.wordsAlike(match.wordGrams(a), match.wordGrams(b), match.wordGrams(titles));
  const titles = ["Hari Narayana Hari Narayana", "724 - Hari Narayana Hari Narayana"];
  const bank1252 = "Hari Narayana Hari Narayana\r\n\r\n\r\nHari Narayana Hari Narayana\r\nHari Narayana Sai Narayana\r\nHari Narayana Hari Narayana\r\nJaya Hari (Sai) Narayana Narayana";
  const bank2368 = "Hari Narayana Hari Narayana \r\nNitya Niranjana Sai Narayana\r\nNarahari Roopa Namo Narayana\r\nRajeeva Lochana Sai Narayana";
  const video = match.wordsOfDescription(SSSB_DESCRIPTION);
  assert.ok(alike(bank1252, video, titles) >= 0.7, "the same bhajan");
  assert.ok(alike(bank2368, video, titles) < 0.55, "another bhajan of the same name");
  assert.equal(alike(bank2368, ["Hari Narayana Hari Narayana", "Hari Narayana Hari Narayana"], titles), null, "a video that gives only its title's words cannot tell");
  const govinda = "Govinda Madhava Gopala Keshava\r\nJaya Nanda Mukunda Nanda Govinda Radhey Gopala [ Govinda Madhava ... ]\r\nGiridhari Giridhari Jaya Radhey Gopala\r\nGhana Shyama Shyama Shyama Jaya Jaya Radhey (Sai) Gopala";
  const otherGovinda = ["Govinda Madhava Gopala Keshava", "Krishna Krishna Radha Krishna", "Krishna Krishna Gopala", "Gokula Bala Gopi Ramana", "Manamohana Madhusudhana Jaya Madhava Jaya Keshava"];
  assert.ok(alike(govinda, otherGovinda, ["Govinda Madhava Gopala Keshava", "Govinda Madhava Gopala Keshava"]) < 0.55, "another bhajan, the same first line");
  assert.equal(alike("Om Sai Ram", ["Om Sai Ram"], ["Om Sai Ram"]), null, "too few words");
  // Words that are only the title, on both sides, under the same title: compared whole.
  assert.equal(alike("Om Namah Shivaya Namo Narayana (4)", ["Om Namah Shivaya Namo Narayana (4)"], ["Om Namah Shivaya Namo Narayana"]), 1);
  // The bank's a chant of its title, the video goes on with other lines: compared whole, other words.
  const chant = "Om Namah Shivay Om Namah\nOm Namah Shivay Om Namah Shivay (3)\nOm Namah Shivay Hari Om Namah Shivay (2)";
  const goesOn = ["Om Namah Shivaya Om Namah Shivaya", "Om Namah Shivaya Namah Om Namah Om", "Gangadhara Hara Gowri Vara", "Kailasa Natha Namah Om", "Gangotri Vasa Sri Sai Natha"];
  assert.ok(alike(chant, goesOn, ["Om Namah Shivay Om Namah Shivay (3)", "Om Namah Shivaya Om Namah Shivaya"]) < 0.55);
});

test("the words decide: namesakes, the bank's twins, close titles with the same words, other words under one name", () => {
  const v = (id, title, words, channel = 0, seconds = 240) => ({ id, title, channel, seconds, views: 0, live: "none", words: words.join("\n") });
  const lines = (text) => text.split(/\r?\n/);
  const B = {
    hari1: "Hari Narayana Hari Narayana\nHari Narayana Sai Narayana\nHari Narayana Hari Narayana\nJaya Hari (Sai) Narayana Narayana",
    hari2: "Hari Narayana Hari Narayana\nNitya Niranjana Sai Narayana\nNarahari Roopa Namo Narayana\nRajeeva Lochana Sai Narayana",
    govinda: "Govinda Madhava Gopala Keshava\nJaya Nanda Mukunda Nanda Govinda Radhey Gopala [ Govinda Madhava ... ]\nGiridhari Giridhari Jaya Radhey Gopala\nGhana Shyama Shyama Shyama Jaya Jaya Radhey (Sai) Gopala",
    ayodhya: "Ayodhya Vasi Ram Hai Dwaraka Mey Aayey\nDwaraka Vasi Shyam Hai Shirdi Mey Aayey\nShirdi Vasi Shyam Hai Parthi Sathya Sai\nBolo Ram Sai Ram Bolo Sathya Sai Ram",
    gajavadana: "Gajavadana Gajanana\nGowri Tanaya Gajanana [ Gajavadana ... ]\nJai Jai Jai Jai Gajanana (3)\nDevadi Deva Gajanana",
    sankata: "Sankata Harana Govinda\nVenkata Ramana Govinda\nPankaja Charana Govinda\nParthi Pureeshwara Govinda (2)\nPaahi Prabho Maam Govinda",
    dama1: "Dama Dama Dama Dama Damaru Baajey\nNachey Shankara Nacherey\nGowri Shankara Nacherey\nHara Hara Mahadeva Nacherey",
    dama2: "Dama Dama Dama Dama Damaru Bajey\nBhola Nath Shiva Shambho Bhajey\nHara Sai Nath Shiva Shambho Bhajey\nGhana Ghana Ghana Ghana Ghanta Bajey",
    sriRama: "Sri Rama Jaya Rama Jaya Jaya Rama\nSri Rama Jaya Rama Sundara Nama\nSri Rama Jaya Rama Mangala Nama\nSri Rama Jaya Rama Atma Rama",
    saiRam: "Sai Ram Sai Ram\nSai Ram Jai Sai Ram\nParthi Pureeshwara Sai Ram\nRaghupathi Raghava Raja Ram\nPatitha Pavana Sita Ram"
  };
  const bank = [
    { id: 1252, title: "Hari Narayana Hari Narayana", lyrics: B.hari1 },
    { id: 2368, title: "Hari Narayana Hari Narayana", lyrics: B.hari2 },
    { id: 787, title: "Govinda Madhava Gopala Keshava", lyrics: B.govinda },
    { id: 788, title: "Govinda Madhava Gopala Keshava (3)", lyrics: B.govinda },
    { id: 661, title: "Ayodhya Vasi Ram Hai Dwaraka Mey Aayey", lyrics: B.ayodhya },
    { id: 2766, title: "Gajavadana Gajanana Gowri Tanaya Gajanana", lyrics: B.gajavadana },
    { id: 1318, title: "Sankata Harana Govinda", lyrics: B.sankata },
    { id: 2029, title: "Dama Dama Dama Dama Damaru Baajey", lyrics: B.dama1 },
    { id: 2030, title: "Dama Dama Dama Dama Damaru Bajey", lyrics: B.dama2 },
    { id: 2985, title: "Sri Rama Jaya Rama Jaya  Rama Sri Rama Jaya Rama Sundara Nama", lyrics: B.sriRama },
    { id: 2421, title: "Sai Ram Sai Ram Gaaye Geet Sada Subah Aur Shyam", lyrics: B.saiRam }
  ];
  const videos = [
    v("sssbHari724", "724 - Hari Narayana Hari Narayana | Sri Sathya Sai Bhajans", match.wordsOfDescription(SSSB_DESCRIPTION)),
    // The channel's own "Govinda Madhava Gopala Keshava" (#277) is another bhajan; its #11 is the bank's.
    v("sssbGovi277", "277 - Govinda Madhava Gopala Keshava | Radio Sai Bhajans", ["Govinda Madhava Gopala Keshava", "Krishna Krishna Radha Krishna", "Krishna Krishna Gopala", "Gokula Bala Gopi Ramana"]),
    v("sssbGovin11", "11 - Govinda Madhava Gopala Keshava | Sri Sathya Sai Bhajans", lines(B.govinda)),
    v("pmlAyodhya1", "Ayodhya Vasi Ram Hain Dwaraka Mein Aye | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", ["Ayodhya Vasi Ram Hain Dwaraka Mein Aye", "Dwarka Vasi Shyam Hain Shirdi Mein Aye", "Shirdi Vasi Shyam Hain Parthi Sathya Sai", "Bolo Ram Sai Ram Bolo Sathya Sai Ram"], 1),
    v("sssbGaja278", "278 - Gajavadana Gajanana | Radio Sai Bhajans", lines(B.gajavadana)),
    v("pmlSankata1", "Sankata Harana Govinda | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", match.wordsOfDescription(PML_DESCRIPTION), 1),
    v("sssbDama125", "125 - Dam Dam Dam Dam Damaru Baje | Radio Sai Bhajans", ["Dam Dam Dam Dam Damaru Baje", "Hara Bholenath Shiva Shambho Bhaje", "Hara Sainath Shiva Shambho Bhaje", "Ghana Ghana Ghana Ghana Ghanta Baje"]),
    // No words in its description: the title alone, and the bank has two bhajans of that name with other words.
    { id: "pmlDamaNone", title: "Dama Dama Dama Dama Damaru Baje | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", channel: 1, seconds: 225, views: 0, live: "none", words: "" },
    v("sssbRama296", "296 - Shri Rama Jaya Rama Jaya Jaya Rama | Radio Sai Bhajans", lines(B.sriRama)),
    v("pmlSaiRam01", "Sai Ram Sai Ram | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", lines(B.saiRam), 1),
    v("pmlSaiGeet1", "Sai Ram Sai Ram Gayen Geet Sada Subah Aur Shyam | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", ["Sai Ram Sai Ram", "Gayen Geet Sada Subah Aur Shyam", "Har Ek Pal Me Har Ek Kshan Mein", "Bhaje Hum Sada Tero Nam", "Koi Kahe Tujhe Janaki Rama"], 1)
  ];
  const r = new Map(match.findMatches(bank, videos).map((x) => [x.bhajan.id, x]));
  // One name, two bhajans in the bank: the video goes to the one whose words it sings; the other is told why not.
  assert.equal(r.get(1252).status, "found");
  assert.equal(r.get(1252).pick.video.id, "sssbHari724");
  assert.equal(r.get(1252).pick.kind, "words");
  assert.equal(r.get(2368).status, "none");
  assert.equal(r.get(2368).note, 'a video of this name sings other words ("724 - Hari Narayana Hari Narayana | Sri Sathya Sai Bhajans")');
  assert.equal(r.get(2368).otherWords.video.id, "sssbHari724");
  // The channel sings another bhajan under the bank's name: not that one; its own (#11) is, for both of the bank's
  // copies of it (#787 and #788 have the same words).
  assert.equal(r.get(787).pick.video.id, "sssbGovin11");
  assert.equal(r.get(788).pick.video.id, "sssbGovin11");
  // A close title (88%) with the same words: found; the same words under the start of the bhajan's title (the
  // channel names it by its first line, 64% alike): found too.
  assert.equal(r.get(661).status, "found");
  assert.equal(r.get(661).pick.video.id, "pmlAyodhya1");
  assert.ok(r.get(661).pick.score < 0.9 && r.get(661).pick.words >= 0.7);
  assert.equal(r.get(2766).status, "found");
  assert.equal(r.get(2766).pick.video.id, "sssbGaja278");
  assert.equal(r.get(2766).pick.kind, "words");
  assert.ok(r.get(2766).pick.score < 0.7);
  // The same words under a title that is neither: only a MAYBE.
  assert.equal(r.get(2985).status, "maybe");
  assert.equal(r.get(2985).note, "the same words, under another title");
  // The same words under the start of its title, while a video of its own name sings other words (the bank's words
  // are another bhajan's, as #2421's are #1837's): only a MAYBE, and the note says why.
  assert.equal(r.get(2421).status, "maybe");
  assert.equal(r.get(2421).shown.video.id, "pmlSaiRam01");
  assert.equal(r.get(2421).note, 'the same words, under another title; a video of this name sings other words ("Sai Ram Sai Ram Gayen Geet Sada Subah Aur Shyam | Prasanthi Mandir Li…")');
  // The same name, other words, and nothing else: NOT FOUND, and the note says why.
  assert.equal(r.get(1318).status, "none");
  assert.match(r.get(1318).note, /^a video of this name sings other words \("Sankata Harana Govinda \| Prasanthi Mandir Live Bhajans/);
  // Two bhajans of one name: the video with words goes to the one it sings; the one without words to neither.
  assert.equal(r.get(2030).pick.video.id, "sssbDama125");
  assert.equal(r.get(2029).status, "maybe");
  assert.equal(r.get(2029).shown.video.id, "pmlDamaNone");
  assert.equal(r.get(2029).note, "the bank has 2 bhajans of this name, and the video gives no words to tell which");

  // A bhajan made of a few names said over and over shares its letters with many: a far title is never enough.
  const narayana = { id: 1286, title: "Narayana Hari Narayana Bhaja Narayana Sai Narayana", lyrics: "Narayana Hari Narayana Bhaja Narayana\nNarayana Hari Narayana Bhaja Narayana Sai Narayana\nNarayana Hari Narayana Narayana Sai Narayana (2)\nNarayana Hari Narayana Jaya Narayana Sai Narayana" };
  const only = match.findMatches([narayana], [videos[0]])[0];
  assert.notEqual(only.status, "found");
});

// ---------------------------------------------------------------- the site: a link alone, kept by the sync
test("the site sets a bhajan's recording link alone: tidy, only if it has none when asked, not a correction", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const auth = await loginAsAdmin();
  const target = await MasterBhajan.findOne({ where: { is_active: true, recording_url: null, origin: "seed", admin_modified: false }, order: [["id", "ASC"]], raw: true });
  const send = (id, body, csrf = auth.csrf) => auth.agent.post(`/api/admin/master-bhajans/${id}/recording`).set("X-CSRF-Token", csrf).set("Accept", "application/json").send(body);

  let res = await send(target.id, { recording_url: "https://www.youtube.com/watch?v=pqgGpCGcyT0&si=Track", only_if_empty: true });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { success: true, changed: true, recording_url: "https://youtu.be/pqgGpCGcyT0" });
  let row = await MasterBhajan.findByPk(target.id, { raw: true });
  assert.equal(row.recording_url, "https://youtu.be/pqgGpCGcyT0");
  assert.equal(Boolean(row.admin_modified), false, "a link alone is not a correction: the words still follow the catalogue");
  assert.equal(row.title, target.title);
  // The catalogue the app reads has it at once.
  const catalog = (await request(app).get("/api/master-bhajans/catalog.json")).body;
  assert.equal(catalog.bhajans.find((b) => b.id === target.id).recording_url, "https://youtu.be/pqgGpCGcyT0");

  // Only if it has none: a bhajan that has a link keeps it, and the answer says which.
  res = await send(target.id, { recording_url: "https://youtu.be/AAAAAAAAAAA", only_if_empty: true });
  assert.deepEqual(res.body, { success: true, changed: false, recording_url: "https://youtu.be/pqgGpCGcyT0" });
  // Otherwise it is replaced; an empty one takes it away.
  res = await send(target.id, { recording_url: "https://youtu.be/AAAAAAAAAAA" });
  assert.deepEqual(res.body, { success: true, changed: true, recording_url: "https://youtu.be/AAAAAAAAAAA" });
  res = await send(target.id, { recording_url: "" });
  assert.deepEqual(res.body, { success: true, changed: true, recording_url: "" });
  assert.equal((await MasterBhajan.findByPk(target.id, { raw: true })).recording_url, null);

  // Refused: a bad link, no link field, a bad number, a bhajan that is not there; without sign-in or form token.
  res = await send(target.id, { recording_url: "javascript:alert(1)" });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /Recording link must/);
  assert.equal((await send(target.id, {})).status, 400);
  res = await send(0, { recording_url: "" });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "Invalid bhajan ID.");
  assert.equal((await send(999999, { recording_url: "https://youtu.be/pqgGpCGcyT0" })).status, 404);
  assert.equal((await send(target.id, { recording_url: "https://youtu.be/pqgGpCGcyT0" }, "wrong-token")).status, 403);
  const anon = await request(app).post(`/api/admin/master-bhajans/${target.id}/recording`).set("Accept", "application/json").send({ recording_url: "https://youtu.be/pqgGpCGcyT0" });
  assert.ok([401, 403].includes(anon.status), String(anon.status));
  assert.equal((await MasterBhajan.findByPk(target.id, { raw: true })).recording_url, null);
});

test("a catalogue change never takes a link given on the site away, and gives its own to bhajans with none", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const { syncMasterBhajans } = require("../services/databaseInitializer");
  const fileChanged = async () => {
    await sequelize.query("DELETE FROM _app_meta WHERE key = 'master_bhajans_sha256'");
    await syncMasterBhajans();
  };
  const plain = await MasterBhajan.findOne({ where: { is_active: true, origin: "seed", admin_modified: false, recording_url: null }, order: [["id", "DESC"]], raw: true });
  await MasterBhajan.update({ recording_url: "https://youtu.be/BBBBBBBBBBB", lyrics: "Changed on the site" }, { where: { id: plain.id } });
  await fileChanged();
  const after = await MasterBhajan.findByPk(plain.id, { raw: true });
  assert.equal(after.recording_url, "https://youtu.be/BBBBBBBBBBB", "the site's link stays");
  assert.equal(after.lyrics, plain.lyrics, "the words follow the catalogue (the bhajan is not a correction)");
  // The catalogue's own link still reaches a bhajan with none (Jaya Sri Ganesha).
  await MasterBhajan.update({ recording_url: null }, { where: { id: 383 } });
  await fileChanged();
  assert.equal((await MasterBhajan.findByPk(383, { raw: true })).recording_url, "https://youtu.be/pqgGpCGcyT0");
  await MasterBhajan.update({ recording_url: null }, { where: { id: plain.id } });
});

// ---------------------------------------------------------------- the whole script
// A stand-in for the YouTube Data API v3: the two channels, their upload lists in pages, the videos' details.
function fakeYouTube(videosByChannel) {
  const calls = [];
  const all = new Map();
  Object.values(videosByChannel).forEach((list) => list.forEach((v) => all.set(v.id, v)));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    calls.push(url.pathname);
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.searchParams.get("key") !== "test-key") return send(400, { error: { code: 400, message: "API key not valid. Please pass a valid API key.", errors: [{ reason: "keyInvalid" }] } });
    if (url.pathname === "/channels") {
      const items = url.searchParams
        .get("id")
        .split(",")
        .map((id) => ({ id, contentDetails: { relatedPlaylists: { uploads: "UU" + id.slice(2) } }, statistics: { videoCount: String((videosByChannel[id] || []).length) } }));
      return send(200, { items });
    }
    if (url.pathname === "/playlistItems") {
      const list = videosByChannel["UC" + url.searchParams.get("playlistId").slice(2)] || [];
      const at = Number(url.searchParams.get("pageToken") || 0);
      const page = list.slice(at, at + 3);
      return send(200, { items: page.map((v) => ({ contentDetails: { videoId: v.id } })), ...(at + 3 < list.length ? { nextPageToken: String(at + 3) } : {}) });
    }
    if (url.pathname === "/videos") {
      const items = url.searchParams
        .get("id")
        .split(",")
        .map((id) => all.get(id))
        .filter((v) => v && !v.removed)
        .map((v) => ({ id: v.id, snippet: { title: v.title, description: v.description || "", liveBroadcastContent: "none" }, contentDetails: { duration: v.duration }, statistics: { viewCount: String(v.views || 0) } }));
      return send(200, { items });
    }
    return send(404, { error: { message: "no such endpoint" } });
  });
  return { server, calls };
}

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

test("the script, from start to end: says each bhajan's result, links the found videos, changes nothing on a dry run", async () => {
  const MasterBhajan = require("../models/MasterBhajan");
  const { run } = require("../scripts/link-youtube-recordings");
  const SSSB = match.CHANNELS[0].id;
  const PML = match.CHANNELS[1].id;
  // A bank as the script first met it, with one link (the catalogue file has had the links it found since 2026-12-26).
  await MasterBhajan.update({ recording_url: null }, { where: { id: { [Op.ne]: 383 } } });
  require("../services/catalogCache").invalidateMasterCache();
  const rows = await MasterBhajan.findAll({ where: { id: [655, 1201, 993, 994, 1933, 383, 2240, 1101] }, raw: true });
  const titles = Object.fromEntries(rows.map((b) => [b.id, b.title]));
  // A description as Sri Sathya Sai Bhajans writes it, with a bhajan's words.
  const described = (id) => "#srisathyasai #bhajans\n\nLyrics:\n\n" + rows.find((b) => b.id === id).lyrics.replace(/\r/g, "") + "\n\nMeaning:\n\nThe meaning of it.";
  assert.deepEqual(titles, {
    383: "Jaya Sri Ganesha Vighna Nasha Gajanana",
    655: "Ananda Sagara Muralidhara",
    993: "Mathuradhipathey Krishna Mukunda",
    994: "Mathuradhipathey Nanda Mukunda",
    1101: "Radhey Govinda Krishna Murari",
    1201: "Vanamali Vasudeva Jaganmohana Radha Ramana",
    1933: "Govinda Bolo Gopala Bolo",
    2240: "Shiva Shambho Hara Hara Shambho"
  });
  const yt = fakeYouTube({
    [SSSB]: [
      { id: "sssbAnanda1", title: "2490 - Ananda Sagara Muralidhara | Sri Sathya Sai Bhajans", duration: "PT4M10S", views: 5000, description: described(655) },
      { id: "sssbGanesh1", title: "738 - Jaya Sri Ganesha Vighnanasha Gajanana | Sri Sathya Sai Bhajans", duration: "PT4M2S" },
      { id: "sssbRadhe01", title: "377 - Radhe Govinda Krishna Murari | Radio Sai Bhajans", duration: "PT3M6S", views: 10, description: described(1101) },
      { id: "sssbVol9xxx", title: "2852 - Vighneshwara Prarthana Vol - 9 | Must Listen Ganesha Bhajans | Sri Sathya Sai Bhajans", duration: "PT25M" },
      { id: "sssbShort01", title: "Govinda Bolo Gopala Bolo #shorts", duration: "PT59S" },
      { id: "sssbGone001", title: "A removed video", duration: "PT4M", removed: true }
    ],
    [PML]: [
      { id: "pmlVanamal1", title: "Vanamali Vasudeva Jagan Mohana Radha Ramana | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", duration: "PT2M51S", description: described(1201) },
      { id: "pmlMathura1", title: "Mathuradhipate Krishna Mukunda | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", duration: "PT3M30S" },
      { id: "pmlRadhe001", title: "Radhe Govinda Krishna Murari | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", duration: "PT3M20S", views: 900000 },
      { id: "pmlShivaIns", title: "Shiva Shambho Hara Hara Shambho | Veena & Violin Instrumental | Deepthi Prasad & Durga Prasad", duration: "PT4M" },
      // The bank's name, another bhajan's words.
      { id: "pmlShivaOth", title: "Shiva Shambho Hara Hara Shambho | Prasanthi Mandir Live Bhajans | Sai Kulwant Hall", duration: "PT4M5S", description: "#prasanthimandirbhajans\n\nLyrics - \nShiva Shambho Hara Hara Shambho\nNataraja Natana Manohara\nChandrakaladhara Jatadhara\nSai Maheshwara Parthi Pureeshwara\n\nRegular Prasanthi Mandir Schedule (IST)" },
      { id: "pmlSession1", title: "Dec 02, 2026 | Morning | Live Vedam, Bhajans & Arati | Prasanthi Nilayam", duration: "PT1H41M41S" }
    ]
  });
  const ytPort = await listen(yt.server);
  const site = http.createServer(app);
  const sitePort = await listen(site);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "yt-link-"));
  const only = new Set([655, 1201, 993, 994, 1933, 383, 2240, 1101]);
  const base = { site: `http://127.0.0.1:${sitePort}`, youtubeApi: `http://127.0.0.1:${ytPort}`, key: "test-key", user: "regular_admin", pass: "AdminPass#12345", only, cacheDir: path.join(work, "cache"), out: path.join(work, "out"), pauseMs: 0, color: false };
  const links = async () => Object.fromEntries((await MasterBhajan.findAll({ where: { id: [...only] }, raw: true })).map((b) => [b.id, b.recording_url || ""]));
  const before = await links();
  // A list kept by the script before it kept the words: read again, not used.
  fs.mkdirSync(base.cacheDir, { recursive: true });
  fs.writeFileSync(path.join(base.cacheDir, "videos.json"), JSON.stringify({ read: new Date().toISOString(), channels: SSSB + "," + PML, videos: [{ id: "oldList0001", title: "Ananda Sagara Muralidhara", channel: 0, seconds: 240, views: 0, live: "none" }] }));
  const withLyrics = JSON.parse(fs.readFileSync(path.join(__dirname, "../master_bhajans.json"), "utf8")).filter((b) => b.lyrics).length;
  try {
    // A dry run: everything found and said; nothing changes; a list is written.
    let lines = [];
    let totals = await run({ ...base, dryRun: true, log: (l) => lines.push(l) });
    let text = lines.join("\n");
    assert.deepEqual([totals.found, totals.byWords, totals.linked, totals.maybe, totals.none], [4, 3, 0, 1, 2], text);
    assert.match(text, /Step 1 of 5: the bank\n {2}1,024 active bhajans; 1 has a link \(kept\); 7 to look for\n {2}their words: ([\d,]+) of 1,024 \(from master_bhajans\.json beside this script\)/);
    assert.equal(text.match(/their words: ([\d,]+) of/)[1], withLyrics.toLocaleString("en-US"));
    assert.match(text, /Step 2 of 5: signing in to the site\n {2}not needed: a dry run changes nothing/);
    assert.match(text, / {2}Sri Sathya Sai Bhajans \(@SriSathyaSaiBhajans\): 6 videos; reading them\n {4}5 videos read/);
    assert.match(text, / {2}4 of them give their words/);
    assert.match(text, / {2}7 bhajan videos kept of 11\n {2}set aside: 1 Short, 2 sessions and long videos, 0 collections, 0 live or coming, 1 instrumentals, talks, stotrams and the like/);
    assert.ok(!text.includes("oldList0001"), "the old list is not used");
    assert.match(text, /#655 Ananda Sagara Muralidhara\n {4}FOUND {6}"2490 - Ananda Sagara Muralidhara \| Sri Sathya Sai Bhajans" \(Sri Sathya Sai Bhajans, 4:10; title 100%, words 100% alike\) https:\/\/youtu\.be\/sssbAnanda1/);
    assert.match(text, /#1101 Radhey Govinda Krishna Murari\n {4}FOUND {6}"377 - Radhe Govinda Krishna Murari \| Radio Sai Bhajans"/, "Sri Sathya Sai Bhajans first, and its words agree");
    assert.match(text, /#993 Mathuradhipathey Krishna Mukunda\n {4}FOUND {6}"Mathuradhipate Krishna Mukunda[^\n]*\(Prasanthi Mandir Live, 3:30; title \d+% alike; no words to compare\)/);
    assert.match(text, /#994 Mathuradhipathey Nanda Mukunda\n {4}MAYBE {6}"Mathuradhipate Krishna Mukunda[^\n]*\n {15}not linked: a close title, not the same; check it by hand/);
    assert.match(text, /#1933 Govinda Bolo Gopala Bolo\n {4}NOT FOUND {2}no video with this title on the two channels/);
    assert.match(text, /#2240 Shiva Shambho Hara Hara Shambho\n {4}NOT FOUND {2}a video of this name sings other words: "Shiva Shambho Hara Hara Shambho \| Prasanthi Mandir Live Bhajans \| Sai Kulwant Hall" \(Prasanthi Mandir Live, 4:05; title 100%, words \d+% alike\) https:\/\/youtu\.be\/pmlShivaOth/);
    assert.match(text, /FOUND {10}4 {2}\(a dry run: run without --dry-run to link them\)\n {13}3 found by their words, 1 by the title alone \(no words to compare\)/);
    assert.ok(!/#383 /.test(text), "a bhajan with a link is not looked for");
    assert.deepEqual(await links(), before);
    const csv = fs.readFileSync(totals.report, "utf8");
    assert.match(path.basename(totals.report), /^youtube-links-\d{8}-\d{4}-dry-run\.csv$/);
    assert.match(csv, /^﻿bhajan,title,result,video,channel,length,title %,words %,link,note\r\n/);
    assert.match(csv, /\r\n655,Ananda Sagara Muralidhara,found,2490 - Ananda Sagara Muralidhara \| Sri Sathya Sai Bhajans,Sri Sathya Sai Bhajans,4:10,100,100,https:\/\/youtu\.be\/sssbAnanda1,dry run: not linked\r\n/);
    assert.match(csv, /\r\n2240,Shiva Shambho Hara Hara Shambho,not found,Shiva Shambho Hara Hara Shambho \| Prasanthi Mandir Live Bhajans \| Sai Kulwant Hall,Prasanthi Mandir Live,4:05,100,\d+,https:\/\/youtu\.be\/pmlShivaOth,a video of this name sings other words\r\n/);
    // The list kept for a day holds the descriptions; the words are taken out of them at each run.
    const kept = JSON.parse(fs.readFileSync(path.join(base.cacheDir, "videos.json"), "utf8"));
    assert.equal(kept.shape, 3);
    assert.equal(kept.videos.find((x) => x.id === "sssbAnanda1").description, described(655));
    assert.equal(kept.videos.find((x) => x.id === "pmlMathura1").description, "");
    assert.ok(kept.videos.every((x) => x.words === undefined));
    const read = yt.calls.length;
    assert.ok(read >= 5, "the channels, their pages and the videos' details");

    // The run: signs in, links the four found videos (only the link changes), says LINKED; the list read once.
    lines = [];
    totals = await run({ ...base, log: (l) => lines.push(l) });
    text = lines.join("\n");
    assert.equal(yt.calls.length, read, "the videos read a moment ago are used again");
    assert.deepEqual([totals.linked, totals.maybe, totals.none, totals.errors], [4, 1, 2, 0], text);
    assert.match(text, / {2}signed in as regular_admin; the site takes recording links/);
    assert.match(text, /#1201 Vanamali Vasudeva Jaganmohana Radha Ramana\n {4}FOUND {6}"Vanamali Vasudeva Jagan Mohana Radha Ramana[^\n]*\n {4}LINKED {5}https:\/\/youtu\.be\/pmlVanamal1/);
    const after = await links();
    assert.deepEqual(after, { ...before, 655: "https://youtu.be/sssbAnanda1", 1201: "https://youtu.be/pmlVanamal1", 993: "https://youtu.be/pmlMathura1", 1101: "https://youtu.be/sssbRadhe01" });
    const modified = await MasterBhajan.findAll({ where: { id: [655, 1201, 993, 1101] }, attributes: ["admin_modified"], raw: true });
    assert.ok(modified.every((b) => !b.admin_modified), "the bhajans are not marked as corrected");

    // Again: the linked ones keep their links and are not looked for; nothing changes.
    lines = [];
    totals = await run({ ...base, log: (l) => lines.push(l) });
    assert.deepEqual([totals.linked, totals.maybe, totals.none], [0, 1, 2]);
    assert.match(lines.join("\n"), / {2}1,024 active bhajans; 5 have a link \(kept\); 3 to look for/);
    assert.deepEqual(await links(), after);

    // What stops it, said plainly: a wrong key, a wrong password, no address.
    const stopped = (p) => p.then(() => "ran", (e) => e.message);
    assert.match(await stopped(run({ ...base, key: "wrong", refresh: true, dryRun: true, log: () => {} })), /^YouTube refused the key: check the YouTube Data API key \(YOUTUBE_API_KEY\)\.$/);
    assert.match(await stopped(run({ ...base, pass: "not-the-password", log: () => {} })), /^The site refused the username or password\. Each site has its own admin accounts .*: check that this one signs in at http:\/\/127\.0\.0\.1:\d+\/admin-login\.$/);
    assert.match(await stopped(run({ ...base, pass: " AdminPass#12345 ", log: () => {} })), /^The site refused the username or password\./, "a password is sent as typed, spaces too");
    assert.match(await stopped(run({ ...base, site: "", log: () => {} })), /^Give the site's address with --site/);
  } finally {
    await MasterBhajan.update({ recording_url: null }, { where: { id: [655, 1201, 993, 1101] } });
    await new Promise((resolve) => yt.server.close(resolve));
    await new Promise((resolve) => site.close(resolve));
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("the script's options: what it is told, or a plain word on what is wrong", () => {
  const { parseArgs } = require("../scripts/link-youtube-recordings");
  const opts = parseArgs(["--site", "https://example.org", "--dry-run", "--only", "37, 383", "--min-score", "0.95", "--limit", "20"]);
  assert.equal(opts.site, "https://example.org");
  assert.equal(opts.dryRun, true);
  assert.deepEqual([...opts.only], [37, 383]);
  assert.equal(opts.minScore, 0.95);
  assert.equal(opts.limit, 20);
  assert.throws(() => parseArgs(["--min-score", "0.5"]), /--min-score is a number from 0\.8 to 1\./);
  assert.throws(() => parseArgs(["--only", "abc"]), /--only takes bhajan numbers/);
  assert.throws(() => parseArgs(["--site"]), /--site needs a value/);
  assert.throws(() => parseArgs(["--what"]), /Unknown option --what/);
  // It runs with Node alone: nothing but Node's own modules and the matching beside it.
  const source = fs.readFileSync(path.join(__dirname, "../scripts/link-youtube-recordings.js"), "utf8");
  const required = [...source.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.deepEqual(required, ["node:fs", "node:os", "node:path", "node:readline", "./youtube-recordings/match"]);
  assert.ok(!/YOUTUBE_API_KEY[^\n]*console\.log|log\([^)]*ctx\.key/.test(source), "the key is never printed");
});
