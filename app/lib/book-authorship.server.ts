// A book's authorship record: every change Carrel committed, who made it, and the report Dustin can hand over.

import { desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { authorship, people } from "~/db/schema";
import type { BookProject } from "~/lib/books.server";
import { tableCell } from "~/lib/novels/frontmatter";
import { requireCan } from "~/lib/people.server";
import { isoDay } from "@drdustinedwards/site-helpers/xml";

export type AuthorshipRow = {
  id: string;
  path: string;
  who: string;
  client: string | null;
  wordsAdded: number;
  wordsRemoved: number;
  commit: string;
  at: string;
};

export async function authorshipRecord(
  db: D1Database,
  project: BookProject,
): Promise<AuthorshipRow[]> {
  requireCan(project, "read");
  const rows = await drizzle(db)
    .select({
      id: authorship.id,
      path: authorship.path,
      name: people.name,
      email: people.email,
      client: authorship.client,
      wordsAdded: authorship.wordsAdded,
      wordsRemoved: authorship.wordsRemoved,
      commit: authorship.commitSha,
      at: authorship.createdAt,
    })
    .from(authorship)
    .innerJoin(people, eq(people.id, authorship.personId))
    .where(eq(authorship.projectId, project.id))
    .orderBy(desc(authorship.createdAt))
    .all();
  return rows.map(({ name, email, ...r }) => ({ ...r, who: name || email }));
}

export function authorshipReport(
  project: BookProject,
  rows: AuthorshipRow[],
  now = new Date(),
): string {
  const byWho = new Map<string, { changes: number; added: number; removed: number }>();
  for (const r of rows) {
    const who = tableCell(r.client ? `${r.client} (AI, on ${r.who}'s instruction)` : r.who);
    const t = byWho.get(who) ?? { changes: 0, added: 0, removed: 0 };
    t.changes++;
    t.added += r.wordsAdded;
    t.removed += r.wordsRemoved;
    byWho.set(who, t);
  }
  const lines = [
    `# Authorship record: ${project.name}`,
    "",
    `Every change Carrel committed to ${project.book}/ in the writing repository, as of ${isoDay(now)}. Words are counted as added and removed between versions, so a changed word counts once each way.`,
    "",
    "## By person",
    "",
    "| Who | Changes | Words added | Words removed |",
    "| --- | ---: | ---: | ---: |",
    ...[...byWho].map(([who, t]) => `| ${who} | ${t.changes} | ${t.added} | ${t.removed} |`),
    "",
    "## Every change",
    "",
    "| When (UTC) | Who | File | Added | Removed | Commit |",
    "| --- | --- | --- | ---: | ---: | --- |",
    ...rows.map(
      (r) =>
        `| ${r.at.slice(0, 16).replace("T", " ")} | ${tableCell(r.client ? `${r.client} (AI)` : r.who)} | ${tableCell(r.path)} | ${r.wordsAdded} | ${r.wordsRemoved} | ${r.commit.slice(0, 7)} |`,
    ),
    "",
  ];
  return lines.join("\n");
}
