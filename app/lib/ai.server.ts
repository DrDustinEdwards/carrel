// What AI sessions may do beyond what the buttons do, and the rules around it. The writes
// still go through content.server.ts, the same functions as the buttons, so every role rule applies unchanged; this adds the AI-only rules on top:
//
// - an AI session is an AI client acting for a person, known by the door it came through;
// - a reviewer (another company's agent) reads and flags, and never writes text or publishes;
// - an AI draft is saved beside the person's own draft, never over it or to the site;
// - publish and unpublish are the Owner's own sessions only (ai-publish.server.ts).

import { sendEmail } from "@dustinedwards/site-runtime/email";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { sha256Hex } from "@dustinedwards/site-runtime/encoding";

import { findings, itemDrafts, siteItems } from "~/db/schema";
import { listItemDrafts, readDoc, readItemDraft, type ProjectRole } from "~/lib/content.server";
import { requireCan, type Viewer } from "~/lib/people.server";
import type { SiteProject } from "~/lib/projects.server";
import { can } from "~/lib/roles";
import { draftForEvent, draftSocialPost } from "~/lib/social/queue.server";
import { normalizeNewlines, wordCount } from "@drdustinedwards/site-helpers/text";

import { errorMessage } from "@dustinedwards/site-runtime/log";
/** The person the OAuth grant belongs to, and the client holding it (its CIMD name), credited on every change. */
export type AiSession = { viewer: Viewer; client: string };

export class AiRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiRefusal";
  }
}

export type ItemFinding = {
  id: number;
  check: string;
  message: string;
  excerpt: string | null;
  status: "open" | "dismissed";
  createdAt: string;
};

export async function itemFindings(
  db: D1Database,
  project: ProjectRole,
  itemId: string,
): Promise<ItemFinding[]> {
  requireCan(project, "read");
  return drizzle(db)
    .select({
      id: findings.id,
      check: findings.checkName,
      message: findings.message,
      excerpt: findings.excerpt,
      status: findings.status,
      createdAt: findings.createdAt,
    })
    .from(findings)
    .where(and(eq(findings.projectId, project.id), eq(findings.path, itemId)))
    .orderBy(desc(findings.createdAt), desc(findings.id))
    .all();
}

function fingerprint(parts: (string | null)[]): Promise<string> {
  return sha256Hex(JSON.stringify(parts));
}

/**
 * A flag from an AI session, a reviewer's above all (design B6: reviewers write findings, never
 * text). Anyone who may comment may flag. The same flag twice is one flag.
 */
export async function addFinding(
  db: D1Database,
  project: ProjectRole,
  session: AiSession,
  itemId: string,
  input: { message: string; excerpt?: string | null },
): Promise<{ id: number; duplicate: boolean }> {
  if (!can(project.role, "comment"))
    throw new AiRefusal("You may not flag anything on this project.");
  const message = input.message.trim();
  if (!message || message.length > 2000)
    throw new AiRefusal("A flag needs a message of up to 2,000 characters.");
  const excerpt = input.excerpt?.trim() || null;
  const check = session.viewer.isReviewer ? "review" : "ai";
  const full = `${message} (from ${session.client})`;
  const key = await fingerprint([check, full, excerpt]);
  const d = drizzle(db);
  const inserted = await d
    .insert(findings)
    .values({
      projectId: project.id,
      path: itemId,
      checkName: check,
      message: full,
      excerpt,
      fingerprint: key,
    })
    .onConflictDoNothing()
    .returning({ id: findings.id });
  if (inserted[0]) return { id: inserted[0].id, duplicate: false };
  const existing = await d
    .select({ id: findings.id })
    .from(findings)
    .where(
      and(
        eq(findings.projectId, project.id),
        eq(findings.path, itemId),
        eq(findings.fingerprint, key),
      ),
    )
    .get();
  return { id: existing!.id, duplicate: true };
}

export type ProjectFlag = ItemFinding & { itemId: string; title: string | null; onSite: boolean };

/**
 * Every flag on a site project, open first then newest first, including flags on items the site does
 * not have (a proof item, a post since deleted), which no editor page can reach. `onSite` says whether
 * Carrel's index of the site has the item.
 */
export async function projectFlags(db: D1Database, project: ProjectRole): Promise<ProjectFlag[]> {
  requireCan(project, "read");
  const rows = await drizzle(db)
    .select({
      id: findings.id,
      itemId: findings.path,
      check: findings.checkName,
      message: findings.message,
      excerpt: findings.excerpt,
      status: findings.status,
      createdAt: findings.createdAt,
      title: siteItems.title,
    })
    .from(findings)
    .leftJoin(
      siteItems,
      and(eq(siteItems.projectId, findings.projectId), eq(siteItems.itemId, findings.path)),
    )
    .where(eq(findings.projectId, project.id))
    .orderBy(
      asc(sql`${findings.status} = 'dismissed'`),
      desc(findings.createdAt),
      desc(findings.id),
    )
    .all();
  return rows.map((r) => ({ ...r, onSite: r.title !== null }));
}

/** Checks and reviewers flag; a person decides. Dismissing clears a flag for publish or export, so it is the Owner's. */
export async function dismissFinding(
  db: D1Database,
  project: ProjectRole,
  viewer: Viewer,
  id: number,
  itemId?: string,
  now = new Date(),
) {
  requireCan(project, "publish");
  const result = await drizzle(db)
    .update(findings)
    .set({ status: "dismissed", dismissedBy: viewer.id, dismissedAt: now.toISOString() })
    .where(
      and(
        eq(findings.id, id),
        eq(findings.projectId, project.id),
        itemId === undefined ? undefined : eq(findings.path, itemId),
      ),
    )
    .returning({ id: findings.id });
  if (result.length === 0) throw new Response("Not found", { status: 404 });
}

export async function saveAiDraft(
  env: Env,
  project: SiteProject,
  session: AiSession,
  itemId: string,
  input: { source: string; note?: string; sources?: string[] },
  fetcher?: typeof fetch,
): Promise<{ id: number; baseVersion: string | null }> {
  if (session.viewer.isReviewer)
    throw new AiRefusal("A reviewer flags; it does not write text. Use carrel_add_finding.");
  if (!can(project.role, "edit")) throw new AiRefusal("You may not write drafts on this project.");
  if (!input.source.trim()) throw new AiRefusal("The draft is empty.");
  let baseVersion: string | null = null;
  try {
    baseVersion = (await readDoc(env, project, itemId, fetcher))?.version ?? null;
  } catch {
    // The site not answering does not stop a draft that lives only in Carrel.
  }
  const [row] = await drizzle(env.DB)
    .insert(itemDrafts)
    .values({
      projectId: project.id,
      itemId,
      personId: session.viewer.id,
      client: session.client,
      body: normalizeNewlines(input.source),
      baseVersion,
      note: (input.note ?? "").trim().slice(0, 500),
      sources: JSON.stringify(input.sources ?? []),
    })
    .returning({ id: itemDrafts.id });
  return { id: row!.id, baseVersion };
}

export type AiDraftSummary = {
  id: number;
  client: string;
  note: string;
  createdAt: string;
  baseVersion: string | null;
  words: number;
};

/** The AI drafts a person's own sessions saved for this item, newest first, with their text. Private to the person. */
export async function listAiDraftSources(
  db: D1Database,
  project: ProjectRole,
  viewer: Viewer,
  itemId: string,
) {
  const rows = await listItemDrafts(db, project, viewer, itemId, "text");
  return rows.map((r) => ({
    id: r.id,
    client: r.client,
    note: r.note,
    createdAt: r.createdAt,
    baseVersion: r.baseVersion,
    source: r.body,
    words: wordCount(r.body),
  }));
}

export const listAiDrafts = async (
  ...args: Parameters<typeof listAiDraftSources>
): Promise<AiDraftSummary[]> =>
  (await listAiDraftSources(...args)).map(({ source: _text, ...r }) => r);

export async function readAiDraft(
  db: D1Database,
  project: ProjectRole,
  viewer: Viewer,
  itemId: string,
  id: number,
) {
  const { body, sources, ...row } = await readItemDraft(db, project, viewer, itemId, "text", id);
  return {
    ...row,
    source: body,
    sources: sources === null ? null : (JSON.parse(sources) as string[]),
  };
}

/** Emails Dustin (the alert address, or `to`) about something an AI did; answers the error when it could not, else null. */
export async function emailDustin(
  env: Env,
  mail: { subject: string; text: string; to?: string },
): Promise<string | null> {
  try {
    const sent = await sendEmail(env.EMAIL, { from: env.ALERT_FROM, to: env.ALERT_EMAIL, ...mail });
    return sent.sent ? null : sent.error;
  } catch (error) {
    return errorMessage(error);
  }
}

/**
 * Stores an AI session's drafted social post for the queue, by the event id the routine was given or
 * by account and item. Social posts are Dustin's alone, so only his own sessions may draft them.
 */
export async function aiDraftSocialPost(
  db: D1Database,
  session: AiSession,
  input:
    | { eventId: number; text: string }
    | { accountKey: string; projectId: number; itemId: string; text: string },
): Promise<{ postId: number }> {
  if (session.viewer.isReviewer || !session.viewer.isOwner)
    throw new AiRefusal("Social posts are Dustin's: only his own sessions may draft them.");
  const result =
    "eventId" in input
      ? await draftForEvent(db, {
          eventId: input.eventId,
          text: input.text,
          createdBy: session.client,
        })
      : await draftSocialPost(db, { ...input, createdBy: session.client });
  if (!result.ok) throw new AiRefusal(result.error);
  return { postId: result.postId };
}
