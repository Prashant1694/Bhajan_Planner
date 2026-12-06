# Restore drill: getting the database back from a backup

Keep this next to the deploy notes. Practise it on the **development** service every few months, so
the steps are familiar before they are ever needed on production.

## 1. Where the copies are

The app writes its backups into a `backups` folder next to the database file (`DB_PATH`):

| Where the app runs | Database | Backups |
|---|---|---|
| Railway (production and development) | `/data/bhajans.db` | `/data/backups/` (on the volume, so they survive deploys) |
| This laptop | `bhajans.db` in the app folder | `backups/` in the app folder |

`BACKUP_DIR` overrides the folder. The file names carry the time the copy was taken, in UTC:

- `daily_2026-11-30T03-15-00-000Z.sqlite`: taken at start-up when the newest daily copy is more than
  20 hours old, and checked every hour after that. The newest copy of each of the last 14 days is kept.
- `before_import_….sqlite` and `before_danger_reset_….sqlite`: taken just before Import Sessions
  writes anything and before Reset History deletes anything. The 20 newest are kept, however old.
- `download_….sqlite`: made fresh each time a super admin chooses **Download backup** in the admin
  sidebar. The 2 newest are kept.

Every file is a complete, consistent SQLite database (made with `VACUUM INTO`). A copy that was
interrupted is left as `….sqlite.partial` and is never used; old ones are removed.

**Off-site copy:** Railway volume backups. They are switched on in the Railway dashboard (open the
volume attached to the service, then its Backups tab, and set a daily and a weekly schedule); nothing in
the app does this. A volume backup holds the whole volume: the database and the `backups` folder.

## 2. Check a backup

Do this before restoring any copy, and as the regular drill. Run it in the app folder (on Railway,
open a shell in the service with `railway ssh`; the app folder is the shell's starting folder):

```sh
node -e '
const sqlite3 = require("sqlite3");
const db = new sqlite3.Database(process.argv[1], sqlite3.OPEN_READONLY);
db.get("PRAGMA integrity_check", (err, row) => {
  console.log(err || row);
  db.get(`SELECT (SELECT COUNT(*) FROM bhajans_submitted_v2) AS submissions,
                 (SELECT MAX(session_date) FROM bhajans_submitted_v2) AS latest_session,
                 (SELECT COUNT(*) FROM singer_dictionary) AS singers,
                 (SELECT COUNT(*) FROM master_bhajans WHERE is_active = 1) AS active_bhajans,
                 (SELECT COUNT(*) FROM admin_users WHERE role = ? AND is_active = 1) AS super_admins`,
    ["super_admin"], (err2, counts) => { console.log(err2 || counts); db.close(); });
});' /data/backups/daily_2026-11-30T03-15-00-000Z.sqlite
```

(In Windows PowerShell, put the script in a file such as `check.js` instead and run
`node check.js <file>`.) A good copy prints `{ integrity_check: 'ok' }`, then counts that look right:
a recent `latest_session`, the usual number of singers and about a thousand active bhajans, and at
least one super admin.

## 3. Restore on Railway

The current database is never overwritten: the service is pointed at a restored copy, so you can go
back at any moment.

1. If the site still works, choose **Download backup** first and keep the file: it is today's state, but
   without the sign-in sessions, singers' PINs and setup codes, visitors' addresses and push devices (they are
   removed from every download). To go back to a complete copy, use one in `/data/backups` (step 2): a
   `before_upgrade_*` copy is the database just before a new version first started.
2. Open a shell in the service (`railway ssh`) and list the copies: `ls -l /data/backups`.
3. Copy the chosen backup to a new name on the volume and check it (step 2):
   `cp /data/backups/daily_2026-11-29T03-15-00-000Z.sqlite /data/bhajans-restored-2026-11-29.db`
4. In the service's **Variables**, set `DB_PATH=/data/bhajans-restored-2026-11-29.db`. Railway
   redeploys and the app starts on the restored copy.
5. Check the site: `/healthz` answers `healthy`; an admin can sign in; the latest session, the
   Singers Directory and the Master Bank look as expected.
6. The old database (`/data/bhajans.db`) is untouched. To undo the restore, set `DB_PATH` back.

Never copy the live `bhajans.db` file on its own while the app runs: the latest changes may still be in
`bhajans.db-wal` beside it. Use the backups or **Download backup**, which are always complete.

**If the volume itself is lost or damaged**, restore a Railway volume backup instead (the volume's
Backups tab, then Restore on the chosen backup). That puts back the whole volume as it was at that
time, database and backups folder included; changes made since then are lost.

## 4. Restore on the laptop

1. Stop the app (Ctrl+C in its terminal).
2. Rename the current files out of the way, all three together:
   `bhajans.db` → `bhajans.db.before-restore`, and the same for `bhajans.db-wal` and `bhajans.db-shm`
   if they exist. (A `-wal` file left from the old database must not meet the restored one.)
3. Copy the backup into the app folder as `bhajans.db`, check it (step 2), and start the app.

## 5. The drill (development service)

1. On the development site, choose **Download backup** and check the file (step 2).
2. Do steps 2 to 5 of section 3 on the development service with one of its daily copies.
3. Set `DB_PATH` back to `/data/bhajans.db` and confirm the site again.
4. Note the date and anything that was unclear here, and correct this page.
