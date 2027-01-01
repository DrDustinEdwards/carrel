// What Carrel's nightly dump must leave out and carry, for d1-dump's runCheckedBackup.
//
// The dump covers D1 alone. Not backed up, and why:
// - OAUTH_KV: the AI door's grants, tokens and registrations. Live credentials a backup bucket must never carry; lost, each
//   AI client signs in again.
// - DOC_ROOM (Durable Objects): each room mirrors its text into D1 `rooms` and its comments into `comments`, which the dump carries.
// - MCP_RATE_LIMIT (Durable Objects): counters that reset every minute.
// - TOOL_CALL_LOG (Durable Objects): the AI door's call log, an audit trail rather than writing; every change a call made is
//   in D1 `authorship` and `item_drafts`.
// - BACKUPS (R2) is where the dumps go. Carrel stores no files of its own: media lives on each site, manuscripts in Google
//   Drive and the private writing repository.

import type { DumpResult } from "@dustinedwards/d1-dump";

/** The cron expression that runs the nightly dump; the other cron in cloudflare.config.ts runs the rest. */
export const BACKUP_CRON = "17 3 * * *";

/**
 * Tables that hold a live credential or a one-time token, which a backup bucket must never carry.
 * google_tokens: Dustin's drive.file refresh token (encrypted, but still a live credential).
 * drive_watch: the change channel's token, which admits Google's notices; the cron opens a new channel when none is there.
 * google_oauth_states: the one-time `state` values of an OAuth sign-in in flight.
 * Any other column whose name says credential fails the night (d1-dump's `credentials`) until it is excluded here or
 * allowed below with its reason.
 */
export const EXCLUDED_TABLES = ["google_tokens", "google_oauth_states", "drive_watch"] as const;

/**
 * Tables that exist nowhere else, so a dump missing one is not a backup: the authorship record, the AI drafts saved
 * beside Dustin's, a person's own unsaved drafts and each room's unsaved text, the flags, the social posts waiting to go,
 * the posts and updates Carrel holds to send at their time (no site stores them), and the history that undo and the audit read.
 */
export const REQUIRED_TABLES = [
  "authorship",
  "item_drafts",
  "drafts",
  "rooms",
  "findings",
  "social_posts",
  "schedules",
  "changes",
  "comments",
  "book_moves",
  "doc_edits",
  "preview_link_records",
  "transcript_changes",
] as const;

/** Carrel cannot run without its Owner, so a dump with no people row is an emptied or wrong database. */
function ownerProblems(dump: DumpResult): string[] {
  const people = dump.tables.find((t) => t.name === "people")?.rows ?? 0;
  return people > 0 ? [] : ["the dump holds no people, so not even the Owner"];
}

/** Columns d1-dump's credential check would flag that hold no credential. */
const CREDENTIAL_ALLOW = {
  "google_keys_seen.private_key_id":
    "the service account key's public id and first-seen date, never the key",
};

export const BACKUP_OPTIONS = {
  // Gzipped, and 14 days here: the Amazon copy (capsid-backups) holds the weekly and monthly history.
  compress: true,
  retention: { policy: { daily: 14, weekly: 0, monthly: 0 } },

  exclude: [...EXCLUDED_TABLES],
  required: [...REQUIRED_TABLES],
  check: ownerProblems,
  credentials: { allow: CREDENTIAL_ALLOW },
};
