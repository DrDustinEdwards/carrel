// A book released on Foxing a chapter at a time: the book is linked to its Foxing book once, and a chapter is sent from
// its own page. Foxing takes it at POST /api/carrel/v1/releases/<id>/chapters with this site's Foxing key, cleans the text
// and stores it for the readers of the read. Sending puts the book's text outside Carrel, so it is the Owner's
// (`send_external`), and like an export it waits while the chapter has an open flag.

import { timedFetch } from "@dustinedwards/site-runtime/http";
import { sha256Hex } from "@dustinedwards/site-runtime/encoding";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { foxingBooks, foxingChapters } from "~/db/foxing";
import { indexedFile, listFiles, listFindings, type BookProject } from "~/lib/books.server";
import { parseFile } from "~/lib/novels/frontmatter";
import { chapterOf, readingOrder, titleFromSegment } from "~/lib/novels/layout";
import { requireCan } from "~/lib/people.server";
import { siteConnection } from "~/lib/sites.server";

export type ChapterStatus = "draft" | "ready";

/** The id in what was typed: the id itself, or the address of the book's page on Foxing (.../write/<id>). */
export function releaseIdFrom(typed: string): string | null {
  const id = typed
    .trim()
    .replace(/^.*\/write\//, "")
    .replace(/[/?#].*$/, "");
  return /^[A-Za-z0-9_-]{6,64}$/.test(id) ? id : null;
}

export async function foxingRelease(db: D1Database, project: BookProject): Promise<string | null> {
  const row = await drizzle(db)
    .select({ id: foxingBooks.release })
    .from(foxingBooks)
    .where(eq(foxingBooks.projectId, project.id))
    .get();
  return row?.id ?? null;
}

/** Links the book to its Foxing book, or with nothing typed unlinks it. What was sent stays on Foxing, and its record here. */
export async function setFoxingRelease(
  db: D1Database,
  project: BookProject,
  typed: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  requireCan(project, "send_external");
  const id = typed.trim() ? releaseIdFrom(typed) : null;
  if (typed.trim() && !id)
    return {
      ok: false,
      error: "Paste the address of the book's page on Foxing, or the id at its end.",
    };
  const d = drizzle(db);
  if (id)
    await d
      .insert(foxingBooks)
      .values({ projectId: project.id, release: id })
      .onConflictDoUpdate({ target: foxingBooks.projectId, set: { release: id } });
  else await d.delete(foxingBooks).where(eq(foxingBooks.projectId, project.id));
  return { ok: true };
}

const sentTo = (project: BookProject, release: string, chapter: string) =>
  and(
    eq(foxingChapters.projectId, project.id),
    eq(foxingChapters.release, release),
    eq(foxingChapters.chapter, chapter),
  );

const row = (db: D1Database, project: BookProject, release: string, chapter: string) =>
  drizzle(db)
    .select()
    .from(foxingChapters)
    .where(sentTo(project, release, chapter))
    .get();

/** The chapter as one Markdown text: its scenes in reading order, a scene break between them. */
async function chapterText(db: D1Database, project: BookProject, chapter: string) {
  const files = readingOrder(await listFiles(db, project)).filter(
    (f) => chapterOf(f.path) === chapter,
  );
  const bodies = await Promise.all(
    files.map(async (f) =>
      parseFile((await indexedFile(db, project, f.path))?.source ?? "").body.trim(),
    ),
  );
  return { paths: files.map((f) => f.path), text: bodies.filter(Boolean).join("\n\n***\n\n") };
}

/** What the chapter's page shows about Foxing: null when the book is not linked or the viewer may not send. */
export async function foxingChapter(db: D1Database, project: BookProject, chapter: string) {
  const release = await foxingRelease(db, project);
  if (!release) return null;
  const [sent, { text }] = await Promise.all([
    row(db, project, release, chapter),
    chapterText(db, project, chapter),
  ]);
  return {
    sentAt: sent?.sentAt ?? null,
    version: sent?.version ?? null,
    status: sent?.status ?? null,
    changed: Boolean(sent?.sentHash) && sent!.sentHash !== (await sha256Hex(text)),
  };
}

export type SendResult = { ok: true; version: number } | { ok: false; error: string };

/**
 * Sends the chapter as it stands in Git to Foxing, as a new chapter the first time and as a new version of the same
 * chapter after that. The change id is kept before the request goes, so a send that timed out and is sent again with the
 * same text is answered by Foxing with its first answer instead of adding the chapter twice.
 */
export async function sendChapter(
  env: Env,
  project: BookProject,
  chapter: string,
  status: ChapterStatus,
  fetcher: typeof fetch = timedFetch,
): Promise<SendResult> {
  requireCan(project, "send_external");
  const release = await foxingRelease(env.DB, project);
  if (!release) return { ok: false, error: "Link the book to its Foxing book in Settings first." };
  const connection = siteConnection(env, "foxing");
  if (connection.state !== "connected")
    return { ok: false, error: `Foxing is not connected: ${connection.detail}` };

  const { paths, text } = await chapterText(env.DB, project, chapter);
  if (!text) return { ok: false, error: "This chapter has no text yet." };
  const flags = (await listFindings(env.DB, project, { status: "open" })).filter((f) =>
    paths.includes(f.path),
  ).length;
  if (flags > 0)
    return {
      ok: false,
      error: `${flags} flag${flags === 1 ? " is" : "s are"} open in this chapter. Fix the text or dismiss each flag before sending.`,
    };

  const d = drizzle(env.DB);
  const sent = await row(env.DB, project, release, chapter);
  const body = JSON.stringify({
    ...(sent?.foxingId ? { chapterId: sent.foxingId } : {}),
    title: titleFromSegment(chapter),
    format: "markdown",
    content: text,
    status,
  });
  const hash = await sha256Hex(body);
  const changeId =
    sent?.pendingChange && sent.pendingHash === hash ? sent.pendingChange : crypto.randomUUID();
  const key = { projectId: project.id, release, chapter };
  await d
    .insert(foxingChapters)
    .values({ ...key, pendingChange: changeId, pendingHash: hash })
    .onConflictDoUpdate({
      target: [foxingChapters.projectId, foxingChapters.release, foxingChapters.chapter],
      set: { pendingChange: changeId, pendingHash: hash },
    });

  let response: Response;
  try {
    response = await fetcher(
      `${connection.origin}/api/carrel/v1/releases/${encodeURIComponent(release)}/chapters?changeId=${changeId}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${connection.key}`,
          "content-type": "application/json",
        },
        body,
      },
    );
  } catch {
    return {
      ok: false,
      error: "Foxing did not answer. Send it again; it will not be added twice.",
    };
  }
  const answer = (await response.json().catch(() => null)) as {
    chapter?: { id?: unknown; contentVersion?: unknown };
    message?: unknown;
  } | null;
  const made = answer?.chapter;
  if (!response.ok || typeof made?.id !== "string" || typeof made.contentVersion !== "number") {
    // A refusal means nothing was stored, so its change id is dropped and a later send is judged afresh. A timeout, a
    // rate limit or a failure may follow a write that was stored, so those keep the id.
    if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status))
      await d
        .update(foxingChapters)
        .set({ pendingChange: null, pendingHash: null })
        .where(sentTo(project, release, chapter));
    return {
      ok: false,
      error:
        typeof answer?.message === "string" && answer.message
          ? `Foxing refused: ${answer.message}`
          : response.ok
            ? "Foxing's answer could not be read. Send it again; it will not be added twice."
            : `Foxing answered ${response.status}.`,
    };
  }
  await d
    .update(foxingChapters)
    .set({
      foxingId: made.id,
      version: made.contentVersion,
      status,
      sentHash: await sha256Hex(text),
      sentAt: new Date().toISOString(),
      pendingChange: null,
      pendingHash: null,
    })
    .where(sentTo(project, release, chapter));
  return { ok: true, version: made.contentVersion };
}
