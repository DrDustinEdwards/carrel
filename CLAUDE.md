# CLAUDE.md - carrel

Carrel, Dustin's private writing hub: Desk (https://desk.dustinedwards.info, behind Access) edits and publishes each site's content through site-api. App code only; no writing is stored here.

## Rules for this repo

- No paid editor platform. Documents live in Carrel or in Dustin's own Google Drive (the Google Docs plan he approved 2026-11-13); references stay in Paperpile.
- Checks and reviewers flag; they never decide. AI never rewrites Dustin's prose unasked. Only the Owner publishes or sends anything outside Carrel, except an Author's own posts on granted projects (`publish_own`, app/lib/roles.ts).
- **Production.** Never deploy, tag, release or run production DDL from a session, except a table drop Dustin approved on a card with row counts; a merge deploys. Back up and restore D1 only with d1-dump.

## Commands

- `npm run typecheck`, then `npm run lint`, then `npm test`. `npm run harness` runs the app against a fake site.
