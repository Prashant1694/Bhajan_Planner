# Bhajan Planner 2.0

Version 2.0.0 is the first release of the new Bhajan Planner to everyone. It brings the new look and the app in
Hindi and Gujarati (both described in [the new look](release-notes-redesign.md)), and what is listed below.
Nothing you have is lost: names, PINs and trusted phones, the bhajans marked and sung, the plans, the recordings,
the reports and their replies all stay.

The first part is for the singers: pass it on as it is. The rest is for the coordinators.

## For everyone who sings

- **The app works without the internet.** The pages you open are kept on your phone: this week's lineup, the
  Songbook, your bhajans, a bhajan's page and the tanpura. Without a connection you see them as they were when you
  last opened them, and the Songbook still searches. Marking a bhajan still needs the internet. Signing out removes
  them from the phone. Coordinators get the same on their phones (the admin pages are never kept there).
- **Change or withdraw your bhajan** until marking closes, from Home or My Hub. If you sing with a partner, they
  are told.
- **Home counts down** to the session and, until you have marked, to the moment marking closes.
- **Mark a bhajan** suggests bhajans not sung in the last six months.
- **Reminders that matter, and only the ones you want.** In Reminders, under "What this phone gets", turn off what
  you do not need: Marking (when it opens, and before it closes if you have not marked), The lineup, Your bhajan (on
  the day you sing, at 5 PM; a bhajan with you as partner; a coordinator's change to yours), Live and recordings,
  and News (the bulletins). The bell in the app still lists everything. A phone can take the bulletins alone, without signing in. "Marking
  closes soon" no longer comes after you marked or after the lineup is locked.
- **Larger text:** Normal, Large or Larger, in My Hub (or in the bell before you sign in).
- **Signing in:** type a few letters to find your name. "Forgot your PIN? Ask for a new one" sends the coordinators a
  request, and they give you a setup code.
- **Listen**, by a bhajan's title, plays its recording from the Sri Sathya Sai Bhajans or Prasanthi Mandir Live channel on
  YouTube without leaving the app. 849 bhajans have one; an admin can add or change a link in the Songbook's editor.
- **Our recordings of a bhajan** are on its page: play just that bhajan, and "Repeat this bhajan" to practise.
  The player has previous and next.
- **The sheet music** opens inside the app on a phone, with Back at the top. Two fingers, or + and −, make it larger;
  the arrow saves it.
- **The live audio** picks up again by itself when the connection drops, and shows on the lock screen.
- **A cancelled or moved session** shows on Home, and every phone is told.
- **Your data:** a new page, in My Hub, on the sign-in page, in About and in Reminders, says what the app keeps
  about you, why, who sees it, for how long, and how to have it removed.

## For the coordinators

### The session console
- **Away that day:** the singers who said in My Hub that they will be away that Thursday, by name.
- **Not marked yet:** while marking is open, the singers who have not marked, the regulars first (those who sang
  in the last 120 days). Tick who to remind and "Remind the ticked singers": each gets a reminder of their own, at most once a
  day. The card says who has no phone with reminders on (they see it in the app's bell only).
- **Cancel or move a session**, with a note for the singers. Every phone is told. A cancelled session's bhajans
  are put aside and come back if you restore it; a moved session takes its bhajans to the new day.
- **Who plays:** the harmonium, the tabla and anyone else, shown on the Live Plan and its PDF.
- Fixes: an unsaved new order is kept or asked about before you leave; Lock asks first, as it tells every singer;
  the deity comes from the list; "Copy" says how many were copied or why none; "Before you lock" reads the deity
  rules of that date; "Marking open" shows only when singers can mark.
- A singer is told when a coordinator moves, edits or removes their bhajan. Every coordinator's change is in the
  audit log with before and after, and a removed entry can be put back with Undo.

### Singers
- **Away soon:** a singer away on a coming Thursday (as they said in My Hub) has an "Away 10 Dec" tag, and the
  "Away soon" filter lists them all.
- **Not singing these days:** in a singer's edit sheet. They leave the sign-in list, the reminders and "Not marked
  yet", and are back as soon as a bhajan is marked for them.
- **Merge two entries** for one person (super admins): the one you keep gets the other's history, saved bhajans,
  phones and reports.
- **Setup codes for all of them:** one printable page of codes for every singer with no PIN (super admins).
- **Deleting a singer** (super admins) now removes what the app keeps about them: their saved bhajans, phones,
  visits, reports and PIN requests, and the notifications meant for them alone. Their bhajans stay in the lineups
  under their name, or, if you tick it, as "A former singer" (in the recordings too). Use it when someone asks to
  have their data removed.

### Records
- **Session history as a spreadsheet**, from the dashboard's "Session history": every session, newest first, with each bhajan, its
  singer, partner, pitch, tempo and raag.
- **A Songbook bhajan's changes** are listed on its page for admins: who changed what, and when.
- **Analytics, rebuilt** from the real lineups (sessions to come are no longer counted, and one bhajan or one
  singer typed two ways counts once), with a PDF of the whole page.

### Live audio and the studio
- The listeners' players reconnect by themselves; the stream is 128 kbps; the studio keeps its state across a
  reload and asks before anything that cannot be undone.
- The studio's editing is gone (the recording is edited in your own audio program). **Publish** takes its place:
  upload the final MP3 with each bhajan's start time, and it is in the Archives and on the bhajans' pages.

## On release day

For whoever puts the new version on the live site (see also [the runbook](RUNBOOK.md)).

1. **Rehearse on a copy first.** Download a backup from the live site (Admin, Download a backup) and run
   `node scripts/rehearse-upgrade.js <the downloaded file>` on a computer with the new version. It starts the new
   version on a copy (nothing is sent anywhere, and the copy is deleted afterwards) and says what the start-up
   changed. "Bhajans in the Songbook whose content the start-up changed" must be 0. The downloaded backup has no
   PINs, so its count of singers without a PIN is not the real one: count them in Admin, Singers instead.
2. **Release.** The first start-up of 2.0.0 takes a full copy of the database before it changes anything
   (`before_upgrade_...` in the server's backups), then adds the new columns and checks them. If a column is
   missing it stops, and the health check fails, rather than showing singers errors.
3. **Setup codes.** A singer with no PIN can no longer make one without a setup code. Print "Setup codes for all of
   them" in Admin, Singers and hand them out, or give them one by one as singers ask.
4. **Admin accounts linked to a singer:** if the rehearsal lists any whose link was removed, link them again in
   Admin, Singers.
5. **Check:** sign in as a singer and as a coordinator, open this Thursday's session, and play the tanpura.
6. **If something goes wrong:** the runbook's "Roll back" and "Restore".

## What stays the same

- How marking opens and closes (Thursday 8 PM to midnight before the session, or locked by a coordinator).
- Signing in with your name and PIN, setup codes, trusted phones.
- The app on your home screen updates by itself.

## The new address

The app now lives at **bhajanplanner.ssssogandhinagar.org**. A phone treats a new address as a new app, so once, at the
new address: sign in with your name and PIN, put the app on your home screen again and turn reminders on again. The
old address says "We have moved"; its button takes you to the same page at the new one and ends the old reminders, so
none comes twice. Then remove the old app. Your bhajans and everything else are there already. If you have no PIN, ask
a coordinator for a setup code.
