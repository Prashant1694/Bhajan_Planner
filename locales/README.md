# The app's languages

`en.json` is the source; `hi.json` (Hindi) and `gu.json` (Gujarati) have the same keys. `terms/<lang>.json` holds
the deity and raag names (`term.deity.<name>`, `term.raag.<name>`, the name lower-cased without spaces).

- Keys are grouped by page: `shell.*`, `home.*`, `songbook.*` ... Keys under `js.`, `common.` and `term.` also go to
  the page scripts (`/i18n/<lang>.js`); a script can only use those.
- Plain text only, no HTML. `{name}` is filled in by the code; every language uses the same placeholders.
- Plurals: `<key>.one` and `<key>.other`, used as `t("<key>", { count })`. In Hindi and Gujarati "one" is 0 and 1.
- Hindi ends a sentence with "।", Gujarati with ".". Digits stay 0-9. Hindi uses "आप", Gujarati "આપ".
- A coordinator can correct any phrase on the admin Languages page without a release; this file is what ships.

`npm test` checks the files: the same keys and placeholders everywhere, every key the code uses exists, none unused.
