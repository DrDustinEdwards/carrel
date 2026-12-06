// Reordering a book from the binder or the corkboard. The new order becomes
// renames of the numbered files, all in ONE commit with the version of each file Carrel indexed, so a
// move never splits across commits and never overwrites a change made elsewhere. After the commit,
// Carrel's own records that name a path follow the file: the index, the flags, the AI drafts beside
// it, the untyped-word count, the comments, the shared working copy and the Google Doc link. A move is recorded in book_moves.

import { inList } from "@dustinedwards/site-runtime/d1";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { bookFiles, bookMoves } from "~/db/schema";
import { listFiles, recheck, type BookProject } from "~/lib/books.server";
import { GitConflict, type NovelsRepo } from "~/lib/novels/repo.server";
import { requireCan, type Viewer } from "~/lib/people.server";
import { roomWork } from "~/lib/rooms.server";
import { planRenames, type ChapterOrder, type Rename } from "~/lib/writing/binder";
import { plural } from "@drdustinedwards/site-helpers/text";
import { logEvent } from "@dustinedwards/site-runtime/log";

export type ReorderResult =
  | { ok: true; renames: Rename[]; commit: string | null }
  | { ok: false; reason: "stale" | "draft" | "conflict" | "failed" | "index"; message: string };

/** The tables that name a book file by its path, and the column that holds it. */
const PATH_COLUMNS = [
  ["book_files", "path"],
  ["findings", "path"],
  // A person's working draft is refused above before the commit; one saved after that check, while Git is moving, follows its file.
  ["drafts", "item_id"],
  ["item_drafts", "item_id"],
  ["untyped_words", "path"],
  ["comments", "item_id"],
  ["rooms", "item_id"],
  ["doc_links", "item_id"],
] as const;

export async function reorderBook(
  env: Pick<Env, "DB" | "DOC_ROOM">,
  repo: NovelsRepo,
  project: BookProject,
  viewer: Viewer,
  desired: ChapterOrder[],
): Promise<ReorderResult> {
  requireCan(project, "edit");
  const db = env.DB;
  const files = await listFiles(db, project);
  const plan = planRenames(
    files.map((f) => f.path),
    desired,
  );
  if (!plan.ok) return { ok: false, reason: "stale", message: plan.error };
  if (plan.renames.length === 0) return { ok: true, renames: [], commit: null };

  // A working draft is tied to its path and to the version it started from: moving the file under it
  // would strand the draft, so the move waits until it is saved or discarded.
  const froms = plan.renames.map((r) => r.from);
  // So is a shared working copy with text no one has saved to Git.
  const held = (
    await db
      .prepare(
        `SELECT item_id AS path FROM drafts WHERE project_id = ?1 AND item_id IN (SELECT value FROM json_each(?2))
         UNION SELECT item_id FROM rooms WHERE project_id = ?1 AND item_id IN (SELECT value FROM json_each(?2)) AND source != saved_source`,
      )
      .bind(project.id, JSON.stringify(froms))
      .all<{ path: string }>()
  ).results;
  // A file's open suggestions live only in its room, under the room's name (its path): a move would
  // leave them behind, so the move waits until they are accepted or rejected.
  const roomed = (
    await db
      .prepare(
        "SELECT item_id AS path FROM rooms WHERE project_id = ?1 AND item_id IN (SELECT value FROM json_each(?2))",
      )
      .bind(project.id, JSON.stringify(froms))
      .all<{ path: string }>()
  ).results;
  for (const { path } of roomed)
    if ((await roomWork(env, project, path)).suggestions > 0) held.push({ path });
  if (held.length > 0) {
    const paths = [...new Set(held.map((h) => h.path))].sort();
    return {
      ok: false,
      reason: "draft",
      message: `${paths.join(", ")} ${paths.length === 1 ? "has" : "have"} a working draft in Carrel. Save it to Git or discard it, then move again.`,
    };
  }

  const sha = new Map(files.map((f) => [f.path, f.sha]));
  const changeId = crypto.randomUUID();
  let commit: string;
  try {
    ({ commit } = await repo.commitMany({
      renames: plan.renames.map((r) => ({
        from: `${project.book}/${r.from}`,
        to: `${project.book}/${r.to}`,
        sha: sha.get(r.from)!,
      })),
      message: `Reorder ${project.book}: ${plural(plan.renames.length, "file")} renumbered\n\nCarrel-Change: ${changeId}`,
      author: { name: viewer.name || viewer.email, email: viewer.email },
    }));
  } catch (error) {
    if (error instanceof GitConflict) {
      return {
        ok: false,
        reason: "conflict",
        message:
          "The book changed in Git since Carrel last read it, so nothing was moved. Refresh the book from Git, then move again.",
      };
    }
    logEvent("book.reorder-failed", { error: String(error) }, { level: "error" });
    return {
      ok: false,
      reason: "failed",
      message: "Git did not accept the move, so nothing was moved.",
    };
  }

  // Two steps through a placeholder, so a file moving onto a path another file is leaving never
  // meets it in the table.
  const temp = (i: number) => `\u0000moving/${changeId}/${i}`;
  const statements: D1PreparedStatement[] = [];
  for (const [table, column] of PATH_COLUMNS) {
    plan.renames.forEach((r, i) =>
      statements.push(
        db
          .prepare(`UPDATE ${table} SET ${column} = ? WHERE project_id = ? AND ${column} = ?`)
          .bind(temp(i), project.id, r.from),
      ),
    );
    plan.renames.forEach((r, i) =>
      statements.push(
        db
          .prepare(`UPDATE ${table} SET ${column} = ? WHERE project_id = ? AND ${column} = ?`)
          .bind(r.to, project.id, temp(i)),
      ),
    );
  }
  statements.push(
    ...plan.renames.map((r) =>
      db
        .prepare(
          "INSERT INTO book_moves (project_id, change_id, from_path, to_path, commit_sha, person_id) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(project.id, changeId, r.from, r.to, commit, viewer.id),
    ),
  );
  // Git has moved. The batch is one transaction, so it is tried twice; if D1 still refuses, the index, the flags and the
  // drafts name the old paths until the next refresh from Git, and the person is told to do that rather than shown a 500.
  for (let attempt = 1; ; attempt++) {
    try {
      await db.batch(statements);
      break;
    } catch (error) {
      logEvent(
        "book.reorder-index-failed",
        { attempt, commit, error: String(error) },
        { level: "error" },
      );
      if (attempt === 2)
        return {
          ok: false,
          reason: "index",
          message: `The files were renumbered in Git (commit ${commit.slice(0, 7)}), but Carrel could not update its own records. Refresh the book from Git.`,
        };
    }
  }

  // The reading order changed, so the timeline check reads every scene again. A failure here does not undo the move.
  await recheck(db, project.id, "all").catch((error: unknown) =>
    logEvent("book.reorder-recheck-failed", { error: String(error) }, { level: "warn" }),
  );
  return { ok: true, renames: plan.renames, commit };
}

/** Every path this file has had, newest first, following the moves back from `path`. */
export async function formerPaths(
  db: D1Database,
  projectId: number,
  path: string,
): Promise<string[]> {
  const rows = await drizzle(db)
    .select({ from: bookMoves.fromPath, to: bookMoves.toPath, id: bookMoves.id })
    .from(bookMoves)
    .where(eq(bookMoves.projectId, projectId))
    .all();
  const paths = [path];
  // Newest move first; a path is followed back through each move that landed on it before.
  const sorted = [...rows].sort((a, b) => b.id - a.id);
  let current = path;
  let before = Infinity;
  for (;;) {
    const move = sorted.find((m) => m.to === current && m.id < before);
    if (!move || paths.includes(move.from) || paths.length > 50) break;
    paths.push(move.from);
    current = move.from;
    before = move.id;
  }
  return paths;
}

/** The moves of this file, for its history: when it was renamed, by whom, from where, in which commit. */
export async function movesOf(db: D1Database, projectId: number, paths: string[]) {
  if (paths.length === 0) return [];
  return drizzle(db)
    .select({
      from: bookMoves.fromPath,
      to: bookMoves.toPath,
      commit: bookMoves.commitSha,
      personId: bookMoves.personId,
      at: bookMoves.createdAt,
    })
    .from(bookMoves)
    .where(and(eq(bookMoves.projectId, projectId), inList(bookMoves.toPath, paths)))
    .all();
}

export async function chapterSources(db: D1Database, projectId: number, paths: string[]) {
  if (paths.length === 0) return new Map<string, string>();
  const rows = await drizzle(db)
    .select({ path: bookFiles.path, source: bookFiles.source })
    .from(bookFiles)
    .where(and(eq(bookFiles.projectId, projectId), inList(bookFiles.path, paths)))
    .all();
  return new Map(rows.map((r) => [r.path, r.source]));
}
