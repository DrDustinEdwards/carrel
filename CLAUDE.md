# CLAUDE.md - carrel

Carrel, Dustin's private writing hub: Desk (https://desk.dustinedwards.info, behind Access) edits and publishes each site's content through site-api. App code only; no writing is stored here.

## Rules for this repo

- **Production.** Deploy, release, tag or change a live database only when Dustin tells you to; otherwise a merge deploys. Back up and restore D1 only with d1-dump.

## Commands

- `npm run typecheck`, then `npm run lint`, then `npm test`. `npm run harness` runs the app against a fake site.
