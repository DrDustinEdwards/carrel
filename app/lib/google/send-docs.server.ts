// Sending a post to Google Docs and bringing the Doc's text back (Owner's send_external). The Drive plumbing is drive.server.ts.

import { and, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { sentDocs } from "~/db/schema";
import { autosave, readDoc, readDraft } from "~/lib/content.server";
import { hasRoom, replaceRoom, roomText, roomWork } from "~/lib/rooms.server";
import { requireCan, type Viewer } from "~/lib/people.server";
import type { SiteProject } from "~/lib/projects.server";

import { DRIVE, splitFrontmatter, uploadAsDoc, type Fetch } from "./drive.server";
import { userAccessToken } from "./oauth.server";
import { timedFetch } from "@dustinedwards/site-runtime/http";
import { normalizeNewlines, wordCount } from "@drdustinedwards/site-helpers/text";

/** Sending outside Carrel is the Owner's (design section 3, "Roles": send externally). */
function requireSend(project: SiteProject) {
  requireCan(project, "send_external");
}

/**
 * Copies a post into a new Google Doc in Dustin's Drive: his working draft if he has one, else the
 * site's text. Only the body goes; the frontmatter stays in Carrel for Import to put back.
 */
export async function sendToDocs(
  env: Env,
  project: SiteProject,
  viewer: Viewer,
  itemId: string,
  fetcher: Fetch = timedFetch,
) {
  requireSend(project);
  const draft = await readDraft(env.DB, project, viewer, itemId);
  // A file open for live editing keeps its working copy in its room, newer than the site's text.
  const room =
    (await hasRoom(env.DB, project.id, itemId)) && (await roomText(env, project, itemId));
  const doc = draft || room ? null : await readDoc(env, project, itemId, fetcher);
  const source = draft?.source ?? (room ? room.markdown : doc?.source);
  if (source === undefined) return { ok: false as const, message: "There is nothing to send yet." };
  const { frontmatter, body } = splitFrontmatter(source);
  const title = /^title:\s*"?(.*?)"?\s*$/m.exec(frontmatter)?.[1] || doc?.title || itemId;

  const token = await userAccessToken(env, viewer.id, fetcher);
  const res = await uploadAsDoc(
    token,
    { name: `${title} (from Carrel)`, type: "text/markdown", body },
    fetcher,
  );
  if (!res.ok)
    return { ok: false as const, message: `Google Docs did not accept the post (${res.status}).` };
  const created = (await res.json()) as { id: string; webViewLink?: string };
  const url = created.webViewLink ?? `https://docs.google.com/document/d/${created.id}/edit`;
  await drizzle(env.DB).insert(sentDocs).values({
    projectId: project.id,
    itemId,
    personId: viewer.id,
    docId: created.id,
    docUrl: url,
    frontmatter,
  });
  return { ok: true as const, docId: created.id, url };
}

export async function lastSentDoc(db: D1Database, project: SiteProject, itemId: string) {
  return (
    (await drizzle(db)
      .select({
        docId: sentDocs.docId,
        url: sentDocs.docUrl,
        frontmatter: sentDocs.frontmatter,
        createdAt: sentDocs.createdAt,
      })
      .from(sentDocs)
      .where(and(eq(sentDocs.projectId, project.id), eq(sentDocs.itemId, itemId)))
      .orderBy(desc(sentDocs.createdAt), desc(sentDocs.id))
      .get()) ?? null
  );
}

/**
 * Brings the Doc's text back as the working copy, never over unsaved work: with changes nobody has
 * saved, it is refused until they are saved or discarded. The frontmatter kept at Send goes back on top.
 */
export async function importFromDocs(
  env: Env,
  project: SiteProject,
  viewer: Viewer,
  itemId: string,
  fetcher: Fetch = timedFetch,
) {
  requireSend(project);
  const sent = await lastSentDoc(env.DB, project, itemId);
  if (!sent)
    return {
      ok: false as const,
      message:
        "This post has not been sent to Google Docs from Carrel, so there is no Doc to import.",
    };
  if (await readDraft(env.DB, project, viewer, itemId)) {
    return {
      ok: false as const,
      message:
        "This post has changes nobody has saved. Save them to the site or discard them first; an import never replaces unsaved work.",
    };
  }
  const work = await roomWork(env, project, itemId);
  if (work.unsaved || work.suggestions > 0)
    return {
      ok: false as const,
      message:
        "The shared working copy has unsaved text or open suggestions. Save or settle them first; an import never replaces unsaved work.",
    };
  const token = await userAccessToken(env, viewer.id, fetcher);
  const res = await fetcher(
    `${DRIVE}/${encodeURIComponent(sent.docId)}/export?mimeType=text%2Fmarkdown`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok)
    return {
      ok: false as const,
      message: `Google did not export the Doc (${res.status}). It may have been deleted or moved out of reach.`,
    };
  const body = normalizeNewlines(await res.text());
  const current = await readDoc(env, project, itemId, fetcher);
  const source = `${sent.frontmatter}${body}`;
  // A file open for live editing takes the import in its room, where everyone sees it.
  if (await hasRoom(env.DB, project.id, itemId))
    await replaceRoom(env, project, viewer, itemId, {
      markdown: source,
      version: current?.version ?? null,
      unsaved: true,
    });
  else
    await autosave(env.DB, project, viewer, itemId, {
      source,
      baseVersion: current?.version ?? null,
    });
  return { ok: true as const, words: wordCount(body) };
}
