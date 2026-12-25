# Runbook: deploy, roll back, restore, rotate secrets

Two Railway services run this repository: **production** builds `main`, **development** builds `develop`
(`bhajanschedular-development.up.railway.app`). Each has its own volume at `/data` (database
`/data/bhajans.db`, backups in `/data/backups/`) and its own environment variables.

Production's address is `bhajanplanner.ssssogandhinagar.org` (since 2026-12-25). The one before it,
`bhajanplanner.typhoone.xyz`, shows "We have moved" (`config/site.js`, `middleware/movedAddress.js`) for as long as it is
a custom domain of the production service. A new address also needs: the authorised JavaScript origin of the Google
sign-in client, the R2 bucket's CORS policy, and `DEFAULT_ORIGINS` in `scripts/bridge-installer/build_installer.py`.

## Deploy

1. Work on a branch; before merging, run the checks CI runs:
   ```sh
   npm run lint      # fails on any warning
   npm test          # unit tests, and the audio bridge's Python tests when Python is installed
   npm run e2e       # a real browser against a test server (about 4 minutes), then the look the live site has
   ```
   `npm run bench` checks the studio's speed floors (one test file at a time; not part of `npm test`).
2. Merge into `develop`. A push to `develop` redeploys the development service: check it there (sign in,
   open a session, the studio).
3. Merge `develop` into `main` only when the development service is good. A push to `main` redeploys
   production. Before a release that changes the database, rehearse it on a copy of production's: download a
   backup (Admin, Download a backup) and run `node scripts/rehearse-upgrade.js <file>`; it starts the new code on a
   copy and reports what the start-up changed (the steps for 2.0.0: `docs/release-notes-2.0.md`, "On release day").
4. Watch the deploy: Railway shows it as a status on the commit in GitHub (green when the new deployment is
   live), and `/healthz` answers once the app is up. CI (Lint & Test on Node 22.x and 24.x) runs on every push.

Start-up runs the database checks and migrations and a Master Bank sync before the app listens (the health
check waits up to 120 s). A deploy gives the old instance 15 s to save its buffered activity and close the
database.

## Roll back

- **Code:** in the Railway service, Deployments, redeploy the last good deployment. Then fix forward with a
  revert commit (`git revert <commit>`, push), so the branch matches what runs.
- **Data:** only if a deploy damaged data; see *Restore*. A migration that added columns or tables does not need
  undoing for older code to run.
- **Before every new version starts**, the app copies the database to `/data/backups/before_upgrade_<time>.sqlite`
  (once per deployed commit, before any start-up change; the 5 newest are kept). That copy is the point to go
  back to when a deploy damaged data: point `DB_PATH` at a copy of it (*Restore*, step 3).
- **Rolling production back to code from before 2026-12** (the release that brought the Sandhya look and the
  languages): that older code re-syncs the Master Bank from its own `master_bhajans.json` at start-up and
  overwrites every catalogue bhajan, admin corrections included, and makes archived catalogue bhajans active
  again. Corrections made since the release are then lost from the live table (they stay in the
  `before_upgrade` and daily copies). Prefer fixing forward; roll back that far only for a site that does not
  work.
- **A start-up that stops with "The database is missing columns the app needs"**: a start-up change failed on a
  core table. The data is as it was (the change did not happen); redeploy the last good deployment, then look at
  the log line just before it for the cause.

## Restore

Follow [restore-drill.md](restore-drill.md): where the copies are (daily for 14 days, safety copies before
Import and Reset, Railway volume backups off-site), how to check a copy, and how to point a service at a
restored copy without overwriting the current database. Practise it on the development service.

## Rotate secrets

Set the new value in the service's Variables in Railway (production and development each have their own), and
redeploy. What each change does:

| Variable | After the change |
|---|---|
| `SESSION_SECRET` | Everyone (admins and singers) signs in again. |
| `CSRF_SECRET` | A form open in a browser at that moment fails once with "This page has expired". |
| `SUPER_ADMIN_PASS` | Nothing for existing accounts: it is used only to create a super admin when none is active. Change an admin's password in **Admin users** (that signs the account out everywhere). |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Existing push subscriptions stop working; people turn notifications on again on their devices. Create a new key pair (`npx web-push generate-vapid-keys`). |
| `GOOGLE_CLIENT_ID` (and its secret in the Google Cloud console) | Google sign-in uses the new client; check the authorised origins of both sites. |
| `CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY` | Create the new token in Cloudflare (R2, API tokens) first, set it on both services, then delete the old one. Uploads in progress fail and continue on the next Upload. |

Secrets never go into the repository (it is public). `.env` is for a local copy only.

## The studio laptop

The audio bridge runs on the studio laptop, not on Railway: one-time setup with
`scripts\setup-bridge-launcher.cmd` (per Windows user, no administrator rights). Python 3.9 or later; on
Windows it needs nothing else, and `python -m pip install -r scripts/requirements.txt` adds the optional extras
(faster stem writing). Its protocol is described in [bridge-protocol.md](bridge-protocol.md).
