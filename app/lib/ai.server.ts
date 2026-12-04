// What AI sessions may do beyond what the buttons do, and the rules around it. The writes
// still go through content.server.ts, the same functions as the buttons, so every role rule applies unchanged; this adds the AI-only rules on top:
//
// - an AI session is an AI client acting for a person, known by the door it came through;
// - a reviewer (another company's agent) reads and flags, and never writes text or publishes;
// - an AI draft is saved beside the person's own draft, never over it or to the site;
// - publish is the Owner's own sessions only, refused while any flag on the item is open, recorded
//   as "published by <client> on <person>'s instruction", and emailed with links to undo it.

import { sendEmail } from "@dustinedwards/site-runtime/email";
import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { sha256Hex } from "@dustinedwards/site-runtime/encoding";

import { changes, findings, itemDrafts, people, siteItems } from "~/db/schema";
import {
  listItemDrafts,
  readDoc,
  readItemDraft,
  writeToSite,
  type ProjectRole,
  type WriteOutcome,
} from "~/lib/content.server";
import { requireCan, type Viewer } from "~/lib/people.server";
import type { SiteProject } from "~/lib/projects.server";
import { can } from "~/lib/roles";
import { siteEntry } from "~/lib/sites.server";
import { draftForEvent, draftSocialPost } from "~/lib/social/queue.server";
import { publishTranscriptDraft, TranscriptRefusal } from "~/lib/transcripts.server";
import { normalizeNewlines, wordCount } from "@drdustinedwards/site-helpers/text";

import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";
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

export type AiPublishResult =
  | { ok: true; version: string; changeId: string; emailed: boolean }
  | { ok: false; message: string };

/**
 * The line the record, the email and the editor all use, naming the person whose instruction it was by
 * their first name, so a co-owner's publish never reads as Dustin's.
 */
export function publishedByLine(client: string, person: string, verb = "Published"): string {
  return `${verb} by ${client} on ${person.trim().split(/\s+/)[0] || person}'s instruction.`;
}

/** Owner only, whatever a shared person's role: decision 2a gives publish and unpublish to Dustin's sessions alone. */
function refuseUnlessOwner(project: SiteProject, session: AiSession): void {
  if (session.viewer.isReviewer) throw new AiRefusal("A reviewer never publishes.");
  if (!session.viewer.isOwner || project.role !== "owner")
    throw new AiRefusal("Only the Owner's own sessions may publish.");
}

/** What refuses any AI publish, a post's or a transcript's, before the site is asked anything. */
async function refuseAiPublish(
  env: Env,
  project: SiteProject,
  session: AiSession,
  itemId: string,
): Promise<void> {
  refuseUnlessOwner(project, session);
  const open = (await itemFindings(env.DB, project, itemId)).filter((f) => f.status === "open");
  if (open.length > 0) {
    throw new AiRefusal(
      `Publish is refused while ${open.length} flag${open.length === 1 ? " is" : "s are"} open on this post: ${open
        .map((f) => f.message)
        .join(" | ")} Dustin fixes the text or dismisses each flag in Carrel first.`,
    );
  }
}

/** The text of one of this person's AI drafts, refused unless it was written from `expectedVersion`. */
async function aiDraftSource(
  db: D1Database,
  project: SiteProject,
  viewer: Viewer,
  itemId: string,
  aiDraftId: number,
  expectedVersion: string,
): Promise<string> {
  const draft = await readAiDraft(db, project, viewer, itemId, aiDraftId).catch(() => null);
  if (!draft)
    throw new AiRefusal(`There is no AI draft ${aiDraftId} of ${itemId} from your sessions.`);
  if (draft.baseVersion !== expectedVersion) {
    throw new AiRefusal(
      `AI draft ${aiDraftId} was written from version ${draft.baseVersion ?? "(none)"}, not ${expectedVersion}. Read the post again and save a new draft from the current version.`,
    );
  }
  return draft.source;
}

const itemBase = (origin: string, project: SiteProject, itemId: string) =>
  `${origin}/p/${encodeURIComponent(project.slug)}/e/${encodeURIComponent(itemId)}`;

/**
 * An AI session's publish of the item at `expectedVersion`: as it stands on the site, or with the text of one of this
 * person's own AI drafts when `aiDraftId` names one. A draft must have been written from that same version, so a newer
 * edit on the site is never overwritten unseen. Every refusal comes before the site is asked anything.
 *
 * It goes live at once, first publications and AI drafts included: Dustin's approval in the conversation is the
 * instruction. Every version is kept, and the email after it links to unpublish and restore.
 */
export async function aiPublish(
  env: Env,
  project: SiteProject,
  session: AiSession,
  itemId: string,
  expectedVersion: string,
  opts: { fetcher?: typeof fetch; carrelOrigin: string; aiDraftId?: number },
): Promise<AiPublishResult> {
  await refuseAiPublish(env, project, session, itemId);
  return publishPostNow(env, project, session, itemId, expectedVersion, opts);
}

async function publishPostNow(
  env: Env,
  project: SiteProject,
  session: AiSession,
  itemId: string,
  expectedVersion: string,
  opts: { fetcher?: typeof fetch; carrelOrigin: string; aiDraftId?: number },
): Promise<AiPublishResult> {
  const source =
    opts.aiDraftId === undefined
      ? undefined
      : await aiDraftSource(
          env.DB,
          project,
          session.viewer,
          itemId,
          opts.aiDraftId,
          expectedVersion,
        );
  // Dustin's own working draft stays: an AI publish never takes his unsaved text away.
  const outcome: WriteOutcome = await writeToSite(
    env,
    project,
    session.viewer,
    itemId,
    { action: "publish", expectedVersion, source },
    opts.fetcher,
    {
      client: session.client,
      keepDraft: true,
    },
  );
  if (!outcome.ok) return { ok: false, message: outcome.message };

  const doc = await readDoc(env, project, itemId, opts.fetcher).catch(() => null);
  const title = doc?.title || itemId;
  const base = itemBase(opts.carrelOrigin, project, itemId);
  const emailed = await recordAiPublication(env, outcome, {
    subject: `Carrel: ${session.client} published "${title}"`,
    text: [
      publishedByLine(session.client, session.viewer.name),
      "",
      `${title} on ${siteEntry(project.site).name}${doc?.path ? `: ${doc.path}` : ""}`,
      `Version ${outcome.version}, change ${outcome.changeId}.`,
      ...(source !== undefined
        ? [`It published the AI draft ${opts.aiDraftId}, replacing version ${expectedVersion}.`]
        : []),
      "",
      `Unpublish it: ${base}/unpublish`,
      `Earlier versions, to restore one: ${base}/history`,
      "",
    ].join("\n"),
  });
  return { ok: true, version: outcome.version, changeId: outcome.changeId, emailed };
}

/**
 * An AI session's unpublish of the item at `expectedVersion`, through the same write as Desk's Unpublish: the post
 * returns to draft and leaves the site. An open flag does not stop it, since taking a post down is the safe way.
 * Publishing it again undoes it, and the email says so.
 */
export async function aiUnpublish(
  env: Env,
  project: SiteProject,
  session: AiSession,
  itemId: string,
  expectedVersion: string,
  opts: { fetcher?: typeof fetch; carrelOrigin: string },
): Promise<AiPublishResult> {
  refuseUnlessOwner(project, session);
  const outcome = await writeToSite(
    env,
    project,
    session.viewer,
    itemId,
    { action: "unpublish", expectedVersion },
    opts.fetcher,
    { client: session.client },
  );
  if (!outcome.ok) return { ok: false, message: outcome.message };

  const doc = await readDoc(env, project, itemId, opts.fetcher).catch(() => null);
  const title = doc?.title || itemId;
  const base = itemBase(opts.carrelOrigin, project, itemId);
  const emailed = await recordAiPublication(env, outcome, {
    subject: `Carrel: ${session.client} unpublished "${title}"`,
    text: [
      publishedByLine(session.client, session.viewer.name, "Unpublished"),
      "",
      `${title} on ${siteEntry(project.site).name}${doc?.path ? `: ${doc.path}` : ""} is a draft now and off the site.`,
      `Version ${outcome.version}, change ${outcome.changeId}.`,
      "",
      `Publish it again: ${base}`,
      "",
    ].join("\n"),
  });
  return { ok: true, version: outcome.version, changeId: outcome.changeId, emailed };
}

/**
 * Records an AI publish and emails Dustin about it now; if the email cannot go, the record keeps the error and the
 * health check reports it. Answers whether it was sent.
 */
async function recordAiPublication(
  env: Env,
  outcome: { changeId: string },
  mail: { subject: string; text: string },
): Promise<boolean> {
  const mark = (set: { emailedAt: string | null; emailError: string | null }) =>
    drizzle(env.DB).update(changes).set(set).where(eq(changes.id, outcome.changeId));
  await mark({ emailedAt: null, emailError: "not sent" });
  const error = await emailDustin(env, mail);
  if (error) {
    logEvent("aiPublish.email-failed", { changeId: outcome.changeId, error }, { level: "error" });
    await mark({ emailedAt: null, emailError: error });
    return false;
  }
  await mark({ emailedAt: new Date().toISOString(), emailError: null });
  return true;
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
 * Puts one of this person's transcript drafts live now (site-api v0.36.0), under the same rules as an AI publish of a
 * post: the Owner's own sessions only, and refused while any flag on the episode is open. Then records and emails it
 * with the link that puts the old transcript back.
 */
export async function aiPublishTranscript(
  env: Env,
  project: SiteProject,
  session: AiSession,
  itemId: string,
  expectedVersion: string,
  draftId: number,
  opts: { fetcher?: typeof fetch; carrelOrigin: string },
) {
  await refuseAiPublish(env, project, session, itemId);
  let published;
  try {
    published = await publishTranscriptDraft(env, project, session.viewer, itemId, draftId, {
      expectedVersion,
      client: session.client,
      fetcher: opts.fetcher,
    });
  } catch (error) {
    if (error instanceof TranscriptRefusal) throw new AiRefusal(error.message);
    throw error;
  }
  const base = itemBase(opts.carrelOrigin, project, itemId);
  const emailed = await recordAiPublication(env, published, {
    subject: `Carrel: ${session.client} published the transcript of "${itemId}"`,
    text: [
      publishedByLine(session.client, session.viewer.name),
      "",
      `The transcript of ${itemId} on ${siteEntry(project.site).name}, from transcript draft ${draftId}.`,
      `Change ${published.changeId}.`,
      "",
      `The transcript it replaced, to put it back: ${base}/transcript/${published.keptDraftId}`,
      "",
    ].join("\n"),
  });
  return { changeId: published.changeId, emailed };
}

export async function lastAiPublication(db: D1Database, project: SiteProject, itemId: string) {
  return (
    (await drizzle(db)
      .select({
        client: sql<string>`${changes.client}`,
        person: people.name,
        publishedAt: changes.createdAt,
        emailedAt: changes.emailedAt,
      })
      .from(changes)
      .innerJoin(people, eq(people.id, changes.personId))
      .where(
        and(
          eq(changes.projectId, project.id),
          eq(changes.itemId, itemId),
          eq(changes.action, "publish"),
          isNotNull(changes.client),
        ),
      )
      .orderBy(desc(changes.createdAt))
      .get()) ?? null
  );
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
