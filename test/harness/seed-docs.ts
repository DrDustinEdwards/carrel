// A section of the harness seed: docs.

import { saveTranscriptDraft } from "~/lib/transcripts.server";
import { finishAuth, startAuth } from "~/lib/google/oauth.server";
import {
  createSocialAccount,
  draftSocialPost,
  recordPublication,
  setSwitches,
} from "~/lib/social/queue.server";
import { CODE } from "../google";
import { SITE_ORIGIN } from "../site";
import {} from "./seed-fixtures";
import type { Seed } from "./seed-setup";
import type { seedPosts } from "./seed-posts";
import type { seedCommunity } from "./seed-community";
import type { seedDrafts } from "./seed-drafts";

export async function seedDocs(
  s: Seed &
    Awaited<ReturnType<typeof seedPosts>> &
    Awaited<ReturnType<typeof seedCommunity>> &
    Awaited<ReturnType<typeof seedDrafts>>,
) {
  const { db, site, google, env, siteId, owner, sitePr, claude } = s;
  // What AIs did in a Doc through Carrel (the Docs activity page).
  for (const [client, model, mode, reason, ids, labeled] of [
    [
      "Claude",
      "Opus 5.5",
      "suggest",
      "Tightened the opening paragraph for length",
      ["suggest.1", "suggest.2"],
      1,
    ],
    ["Grok Bot", null, "comment", "The flood date here differs from chapter 2", ["c.1"], 1],
    ["Claude", null, "suggest", "Fixed two typos", ["suggest.3"], 0],
  ] as const) {
    await env.DB.prepare(
      "INSERT INTO doc_edits (file_id, person_id, client, model, kind, reason, change, google_ids, labeled) VALUES ('m1', ?, ?, ?, ?, ?, '[]', ?, ?)",
    )
      .bind(owner.id, client, model, mode, reason, JSON.stringify(ids), labeled)
      .run();
  }
  const start = new URL(await startAuth(env, owner, "https://carrel.test"));
  await finishAuth(
    env,
    owner,
    new URLSearchParams({ code: CODE, state: start.searchParams.get("state") ?? "" }),
    "https://carrel.test",
    google.fetch,
  );

  await createSocialAccount(db, owner, {
    key: "example-bluesky",
    name: "Example Co",
    platform: "bluesky",
    kind: "brand",
    handle: "example.bsky.social",
    projectId: siteId,
  });
  await createSocialAccount(db, owner, {
    key: "dustin-bluesky",
    name: "Dustin Edwards",
    platform: "bluesky",
    kind: "personal",
    handle: "dustinedwards.bsky.social",
    projectId: siteId,
  });
  const accounts = await db
    .prepare("SELECT id, key FROM social_accounts")
    .all<{ id: number; key: string }>();
  for (const a of accounts.results)
    await setSwitches(db, owner, a.id, { enabled: true, dailyCap: 2 });
  for (const slug of ["alerts-wait", "autumn-release-notes"]) {
    await recordPublication(db, siteId, {
      id: slug,
      title:
        slug === "alerts-wait"
          ? "Why the monitor waits before it pages you"
          : "Notes on the autumn release",
      url: `${SITE_ORIGIN}/blog/${slug}`,
      summary: "",
    });
  }
  await draftSocialPost(db, {
    accountKey: "example-bluesky",
    projectId: siteId,
    itemId: "alerts-wait",
    text: "New on dustinedwards.info: why a watcher should wait for a pattern before it pages you. https://dustinedwards.info/blog/alerts-wait",
    createdBy: "Claude Code",
  });
  await db.prepare("UPDATE social_posts SET status = 'awaiting' WHERE status = 'drafted'").run();
  const event = await db
    .prepare("SELECT id, account_id FROM social_events ORDER BY id LIMIT 1")
    .first<{ id: number; account_id: number }>();
  if (event) {
    await db
      .prepare(
        "INSERT INTO social_posts (account_id, event_id, text, source, status, lint, created_by) VALUES (?, ?, ?, 'routine', 'held', ?, 'Claude Code')",
      )
      .bind(
        event.account_id,
        event.id,
        "The monitor waits. Here is why, in three sentences and one chart that will change how you think about alerts.",
        JSON.stringify([
          'Uses an AI habit: "chart that will change"',
          "Over 120 characters before the link",
        ]),
      )
      .run();
  }
  // A transcript fix beside an episode's machine-made transcript: the transcript draft page.
  site.adapter.transcripts.set(
    "alerts-wait",
    [
      "WEBVTT",
      "",
      "00:00:01.000 --> 00:00:05.000",
      "Welcome back. Today the watcher waits for a pattern.",
      "",
      "00:00:05.000 --> 00:00:09.000",
      "Three failed checks in a roe is the pattern it waits for.",
      "",
      "00:01:12.000 --> 00:01:16.000",
      "Pager duty is the cost of a watcher that does not.",
      "",
    ].join("\n"),
  );
  await saveTranscriptDraft(
    env,
    sitePr,
    claude,
    "alerts-wait",
    {
      edits: [
        { find: "in a roe", replace: "in a row" },
        { find: "Pager duty", replace: "Paging" },
      ],
      note: "Two misheard words.",
    },
    site.fetch,
  );
  // Work waiting on the Owner, for Home: a post whose time passed, an AI draft and two flags.
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO site_items (project_id, item_id, kind, title, status, path, publish_at, synced_at) VALUES (?, 'weekly-notes', 'post', 'Weekly notes', 'scheduled', '/blog/weekly-notes', ?, '2026-10-03T00:00:00Z')",
    ).bind(siteId, new Date(Date.now() - 2 * 3_600_000).toISOString()),
    env.DB.prepare(
      "INSERT INTO item_drafts (project_id, item_id, person_id, client, kind, body) VALUES (?, 'weekly-notes', ?, 'Claude', 'text', '---\ntitle: Weekly notes\n---\nAn AI draft.\n')",
    ).bind(siteId, owner.id),
    env.DB.prepare(
      "INSERT INTO findings (project_id, path, check_name, message, fingerprint) VALUES (?, 'blog/alerts-wait.md', 'em-dash', 'An em dash', 'a'), (?, 'blog/alerts-wait.md', 'filler', 'Filler phrase', 'b')",
    ).bind(siteId, siteId),
  ]);
}
