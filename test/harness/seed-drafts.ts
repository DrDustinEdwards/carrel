// A section of the harness seed: drafts.

import { addFinding, saveAiDraft } from "~/lib/ai.server";
import { autosave, writeToSite } from "~/lib/content.server";
import { refreshIndex } from "~/lib/index.server";
import { post } from "./seed-fixtures";
import type { Seed } from "./seed-setup";
import type { seedPosts } from "./seed-posts";
import type { seedCommunity } from "./seed-community";

export async function seedDrafts(
  s: Seed & Awaited<ReturnType<typeof seedPosts>> & Awaited<ReturnType<typeof seedCommunity>>,
) {
  const { db, site, env, siteId, owner, rosaV, sitePr } = s;
  // Dustin's own working copy of one draft, so the editor shows a draft saved in Carrel.
  const draftDoc = await site.adapter.content.get("what-a-carrel-is-for");
  await autosave(db, sitePr, owner, "what-a-carrel-is-for", {
    source: `${draftDoc!.source.trimEnd()}\n\nThe habit is simple: one door, one desk, one thing to finish.\n`,
    baseVersion: draftDoc!.version,
  });

  // A post the site changed under Dustin's unsaved text in Carrel, so its editor opens on the merge view.
  const moved = (title: string, tags: string, paras: string[]) =>
    `---\ntitle: "${title}"\ntags: [${tags}]\n---\n\n${paras.join("\n\n")}\n`;
  const first = await site.adapter.content.saveDraft("a-post-that-moved", {
    source: moved("A post that moved", "notes", [
      "One opening.",
      "A middle paragraph.",
      "The close.",
    ]),
    expectedVersion: null,
    changeId: "seed-moved-1",
  });
  await autosave(db, sitePr, owner, "a-post-that-moved", {
    source: moved("A post that moved", "notes, drafts", [
      "One opening, rewritten in Carrel.",
      "A middle paragraph, edited in Carrel.",
      "The close.",
    ]),
    baseVersion: first.version,
  });
  await site.adapter.content.saveDraft("a-post-that-moved", {
    source: moved("A post that moved on the site", "notes", [
      "One opening.",
      "A middle paragraph, edited on the site.",
      "The close.",
      "A paragraph the site added.",
    ]),
    expectedVersion: first.version,
    changeId: "seed-moved-2",
  });

  // Flags and AI drafts on the site.
  const claude = { viewer: owner, client: "Claude Code" };
  await addFinding(db, sitePr, claude, "counting-what-the-build-skips", {
    message:
      "The second paragraph claims the build skips nothing, which the first paragraph contradicts",
    excerpt: "A build that skips silently is a build you cannot reason about.",
  });
  await addFinding(db, sitePr, claude, "counting-what-the-build-skips", {
    message: "No source for the skipped-count figure",
    excerpt: null,
  });
  await addFinding(db, sitePr, { viewer: owner, client: "Grok Build" }, "alerts-wait", {
    message: "Three in a row is not defined before it is used",
    excerpt: "Three failed checks in a row is a pattern",
  });
  await saveAiDraft(
    env,
    sitePr,
    claude,
    "counting-what-the-build-skips",
    {
      source: post(
        "Counting what the build skips",
        "counting-what-the-build-skips",
        "",
        "2026-10-01",
        ["build"],
        "An alternative opening, written beside yours \u2014 a seamless way in.\n\nThe build logs every skip with a reason, and the count is the first line of the summary.",
      ),
      note: "A tighter opening, for you to take or leave.",
    },
    site.fetch,
  );
  void rosaV;

  // One draft with a history, a working copy that has moved on from the site, and an AI draft beside it:
  // the screens that show revisions, diffs and draft compare. Added after the other AI draft, so its id is 2.
  const REFRESH = "how-the-index-refreshes";
  const refreshTitle = "How the index refreshes";
  let refreshVersion: string | null = null;
  for (const body of [
    "The index is a copy of the site's list. It is read again every fifteen minutes.",
    "The index is a copy of the site's list. It is read again every fifteen minutes, and after every save.\n\nA save writes the new title and text at once, so the list never lags behind the editor.",
    "The index is a copy of the site's list. It is read again every fifteen minutes, and after every save.\n\nA save writes the new title and text at once, so the list never lags behind the editor.\n\nThe site stays the authority. When the two disagree, the next refresh wins.",
  ]) {
    const saved = await writeToSite(
      env,
      sitePr,
      owner,
      REFRESH,
      {
        action: "save",
        source: post(
          refreshTitle,
          REFRESH,
          "A note on the cached list.",
          "2026-10-03",
          ["carrel", "index"],
          body,
        ),
        expectedVersion: refreshVersion,
      },
      site.fetch,
    );
    if (!saved.ok) throw new Error(saved.message);
    refreshVersion = saved.version;
  }
  const refreshDoc = await site.adapter.content.get(REFRESH);
  await autosave(db, sitePr, owner, REFRESH, {
    source:
      refreshDoc!.source
        .replace("is read again every fifteen minutes,", "is read again every quarter hour,")
        .trimEnd() + "\n\nA refresh that finds nothing new changes nothing.\n",
    baseVersion: refreshDoc!.version,
  });
  await saveAiDraft(
    env,
    sitePr,
    claude,
    REFRESH,
    {
      source: post(
        refreshTitle,
        REFRESH,
        "A note on the cached list.",
        "2026-10-03",
        ["carrel", "index"],
        "The index copies the site's list and reads it again every fifteen minutes and after each save.\n\nThe site is the authority: when the two disagree, the next refresh wins.",
      ),
      note: "A shorter version, for you to take or leave.",
    },
    site.fetch,
  );
  await refreshIndex(env, { id: siteId, site: "dustinedwards" });
  // The site's lab registry rows, as the real site lists them: data kinds that must stay out of the Posts list.
  const registry: [string, string][] = [
    ["equipment.heat-block", "equipment"],
    ["equipment.nanodrop", "equipment"],
    ["reagent.agar", "reagent"],
    ["primer.16s-fwd", "primer"],
    ["strain.k12", "strain"],
  ];
  await env.DB.batch(
    registry.map(([id, kind]) =>
      env.DB.prepare(
        "INSERT INTO site_items (project_id, item_id, kind, title, status, synced_at) VALUES (?, ?, ?, ?, 'published', '2026-10-03T00:00:00Z')",
      ).bind(siteId, id, kind, id),
    ),
  );

  return { first, claude };
}
