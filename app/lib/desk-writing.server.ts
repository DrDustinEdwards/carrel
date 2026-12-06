// What Home shows of the person's own writing: the posts with unsaved text, and the words typed today.

import { and, eq, isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { authorship } from "~/db/schema";
import { byId } from "~/lib/desk.server";
import type { Viewer, VisibleProject } from "~/lib/people.server";

const postHref = (slug: string, itemId: string) =>
  `/p/${encodeURIComponent(slug)}/e/${encodeURIComponent(itemId)}`;

export type Continue = { projectName: string; title: string; href: string; at: string };

/** The last posts with text nobody has saved: this person's own drafts and shared rooms, newest first. */
export async function continueWriting(
  db: D1Database,
  viewer: Viewer,
  visible: VisibleProject[],
  limit = 3,
): Promise<Continue[]> {
  const known = byId(visible);
  // Only this person's sites are read, so rooms of projects they cannot open never use up the page before it is filtered.
  const sites = visible.filter((p) => p.kind === "site").map((p) => p.id);
  if (sites.length === 0) return [];
  const marks = sites.map(() => "?").join(",");
  const rows = (
    await db
      .prepare(
        `SELECT project_id AS projectId, item_id AS itemId, source, updated_at AS at FROM drafts WHERE person_id = ? AND project_id IN (${marks})
         UNION ALL SELECT project_id, item_id, source, updated_at FROM rooms WHERE source != saved_source AND project_id IN (${marks})
         ORDER BY at DESC LIMIT ?`,
      )
      .bind(viewer.id, ...sites, ...sites, limit * 6)
      .all<{ projectId: number; itemId: string; source: string; at: string }>()
  ).results;
  const seen = new Set<string>();
  const out: Continue[] = [];
  for (const r of rows) {
    const p = known.get(r.projectId);
    if (!p || p.kind !== "site" || seen.has(`${r.projectId}/${r.itemId}`)) continue;
    seen.add(`${r.projectId}/${r.itemId}`);
    // The title is the frontmatter's, not a "title:" line somewhere in the text.
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(r.source)?.[1] ?? "";
    const title = /^title:\s*(.+?)\s*$/m.exec(front)?.[1]?.replace(/^["']|["']$/g, "") ?? r.itemId;
    out.push({ projectName: p.name, title, href: postHref(p.slug, r.itemId), at: r.at });
    if (out.length === limit) break;
  }
  return out;
}

/** Words typed in the last 24 hours in each project, this person's own typing only (as the progress chart counts). */
export async function typedToday(
  db: D1Database,
  viewer: Viewer,
  visible: VisibleProject[],
  now = new Date(),
): Promise<{ name: string; words: number; href: string }[]> {
  const known = byId(visible);
  const since = new Date(now.getTime() - 24 * 3_600_000).toISOString();
  const rows = await drizzle(db)
    .select({
      projectId: authorship.projectId,
      typed: sql<number>`coalesce(sum(${authorship.wordsTyped}), 0)`,
    })
    .from(authorship)
    .where(
      and(
        eq(authorship.personId, viewer.id),
        sql`${authorship.client} is null`,
        isNotNull(authorship.wordsTyped),
        sql`${authorship.createdAt} >= ${since}`,
      ),
    )
    .groupBy(authorship.projectId)
    .all();
  return rows
    .flatMap((r) => {
      const p = known.get(r.projectId);
      return p && r.typed > 0
        ? [
            {
              name: p.name,
              words: r.typed,
              href: p.kind === "book" ? `/b/${p.slug}` : `/p/${p.slug}`,
            },
          ]
        : [];
    })
    .sort((a, b) => b.words - a.words);
}
