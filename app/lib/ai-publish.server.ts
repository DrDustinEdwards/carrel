// An AI session's publish, unpublish and rename. The write is the one the buttons make (writeToSite,
// publishTranscriptDraft, the posts list's rename); this adds the AI-only rules: the Owner's own sessions only, a publish refused while any flag
// on the item is open, recorded as "<verb> by <client> on <person>'s instruction", and emailed with the link that undoes it.

import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { changes, people } from "~/db/schema";
import { AiRefusal, type AiSession, emailDustin, itemFindings, readAiDraft } from "~/lib/ai.server";
import { readDoc, writeToSite } from "~/lib/content.server";
import type { Viewer } from "~/lib/people.server";
import { postsSource } from "~/lib/posts.server";
import type { SiteProject } from "~/lib/projects.server";
import { siteEntry } from "~/lib/sites.server";
import { publishTranscriptDraft, TranscriptRefusal } from "~/lib/transcripts.server";
import { runPostsIntent } from "@dustinedwards/site-api/admin";
import { logEvent } from "@dustinedwards/site-runtime/log";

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

/** Owner only, whatever a shared person's role: decision 2a gives publish, unpublish and rename to Dustin's sessions alone. */
function refuseUnlessOwner(project: SiteProject, session: AiSession, verb = "publish"): void {
  if (session.viewer.isReviewer) throw new AiRefusal("A reviewer never publishes.");
  if (!session.viewer.isOwner || project.role !== "owner")
    throw new AiRefusal(`Only the Owner's own sessions may ${verb}.`);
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
  return writeAndTell(
    env,
    project,
    session,
    itemId,
    { action: "publish", expectedVersion, source },
    opts,
    (base) => [
      ...(source !== undefined
        ? [`It published the AI draft ${opts.aiDraftId}, replacing version ${expectedVersion}.`]
        : []),
      "",
      `Unpublish it: ${base}/unpublish`,
      `Earlier versions, to restore one: ${base}/history`,
    ],
  );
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
  return writeAndTell(
    env,
    project,
    session,
    itemId,
    { action: "unpublish", expectedVersion },
    opts,
    (base) => ["It is a draft now and off the site.", "", `Publish it again: ${base}`],
  );
}

/**
 * An AI session's rename of the item at `expectedVersion`, through the posts list's own Rename: the post moves to the
 * address `newId` names, and the site answers a once-live address with a redirect to it. Renaming it back undoes it.
 */
export async function aiRename(
  env: Env,
  project: SiteProject,
  session: AiSession,
  itemId: string,
  newId: string,
  expectedVersion: string,
  opts: { fetcher?: typeof fetch; carrelOrigin: string },
) {
  refuseUnlessOwner(project, session, "rename");
  if (newId === itemId) throw new AiRefusal("That is its id already.");
  const was = await readDoc(env, project, itemId, opts.fetcher);
  const source = postsSource(env, project, session.viewer, {
    fetcher: opts.fetcher,
    client: session.client,
  });
  const record = source.record!;
  let changeId = "";
  source.record = async (write) => {
    await record(write);
    changeId = write.changeId;
  };
  const form = new FormData();
  for (const [name, value] of Object.entries({
    intent: "rename",
    ids: itemId,
    versions: expectedVersion,
    newId,
  }))
    form.set(name, value);
  const done = await runPostsIntent(source, form);
  const outcome = "outcomes" in done ? done.outcomes?.[0] : undefined;
  if (!done.ok || !changeId) throw new AiRefusal(outcome?.message ?? done.message);
  const doc = await readDoc(env, project, newId, opts.fetcher);
  const emailed = await recordAiPublication(
    env,
    { changeId },
    {
      subject: `Carrel: ${session.client} renamed "${doc?.title || newId}"`,
      text: [
        publishedByLine(session.client, session.viewer.name, "Renamed"),
        "",
        `${doc?.title || newId} on ${siteEntry(project.site).name}, from ${was?.path ?? itemId} to ${doc?.path ?? newId}.`,
        `Change ${changeId}.`,
        "",
        `Open it: ${itemBase(opts.carrelOrigin, project, newId)}`,
        "",
      ].join("\n"),
    },
  );
  return { item: newId, version: doc?.version, path: doc?.path, changeId, emailed };
}

/**
 * Makes an AI publish or unpublish through Desk's write, credited to the client, then records it and emails Dustin
 * what happened. Dustin's own working draft stays: an AI write never takes his unsaved text away.
 */
async function writeAndTell(
  env: Env,
  project: SiteProject,
  session: AiSession,
  itemId: string,
  request:
    | { action: "publish"; expectedVersion: string; source?: string }
    | { action: "unpublish"; expectedVersion: string },
  opts: { fetcher?: typeof fetch; carrelOrigin: string },
  lines: (base: string) => string[],
): Promise<AiPublishResult> {
  const outcome = await writeToSite(env, project, session.viewer, itemId, request, opts.fetcher, {
    client: session.client,
    keepDraft: true,
  });
  if (!outcome.ok) return { ok: false, message: outcome.message };
  const verb = request.action === "publish" ? "Published" : "Unpublished";
  const doc = await readDoc(env, project, itemId, opts.fetcher).catch(() => null);
  const title = doc?.title || itemId;
  const emailed = await recordAiPublication(env, outcome, {
    subject: `Carrel: ${session.client} ${verb.toLowerCase()} "${title}"`,
    text: [
      publishedByLine(session.client, session.viewer.name, verb),
      "",
      `${title} on ${siteEntry(project.site).name}${doc?.path ? `: ${doc.path}` : ""}`,
      `Version ${outcome.version}, change ${outcome.changeId}.`,
      ...lines(itemBase(opts.carrelOrigin, project, itemId)),
      "",
    ].join("\n"),
  });
  return { ok: true, version: outcome.version, changeId: outcome.changeId, emailed };
}

/**
 * Records an AI publish or rename and emails Dustin about it now; if the email cannot go, the record keeps the error and the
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
