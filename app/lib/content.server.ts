// Every read and write of a site's content that Carrel performs for a person: autosave to D1, and
// the writes it sends through site-api. Roles are checked here, not only in the route, so every
// door (the UI and the MCP tools) is held to the same rule.

import type { ContentDoc } from "@dustinedwards/site-api";
import { SiteApiError } from "@dustinedwards/site-api/client";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { changes, drafts, itemDrafts, rooms } from "~/db/schema";
import { faultLevel, indexDoc, isRateLimited } from "~/lib/index.server";
import { checkLegalWrite } from "~/lib/legal.server";
import { missingAltRefusal, postFieldRefusal, searchFieldRefusal } from "~/lib/seo-checks";
import { listedFields } from "~/lib/seo.server";
import { forbid, requireCan, type Viewer } from "~/lib/people.server";
import type { SiteProject } from "~/lib/projects.server";
import { can, mayPublish, type Role } from "~/lib/roles";
import { publicUrl, siteClient } from "~/lib/sites.server";
import { recordPublication, summaryFrom } from "~/lib/social/queue.server";
import { heldFor, hold, release, type Held } from "~/lib/schedules.server";
import { logEvent } from "@dustinedwards/site-runtime/log";

export const draftOf = (projectId: number, itemId: string, personId: number) =>
  and(eq(drafts.projectId, projectId), eq(drafts.itemId, itemId), eq(drafts.personId, personId));

export type Draft = { source: string; baseVersion: string | null; updatedAt: string };

type WriteAction = "save" | "publish" | "schedule" | "unschedule" | "unpublish";

export type WriteOutcome =
  | {
      ok: true;
      action: WriteAction;
      version: string;
      status: ContentDoc["status"];
      changeId: string;
    }
  | { ok: false; reason: "conflict"; currentVersion: string | null; message: string }
  | { ok: false; reason: "refused" | "failed"; message: string };

/** Enough of a project to check a role on it: a site or a book. Drafts are keyed by project and item either way. */
export type ProjectRole = { id: number; role: Role };

/** A 404 from the site means the item is not there yet, which is how a new post starts. */
export async function readDoc(
  env: Env,
  project: SiteProject,
  itemId: string,
  fetcher?: typeof fetch,
): Promise<ContentDoc | null> {
  requireCan(project, "read");
  try {
    return await siteClient(env, project.site, fetcher).get(itemId);
  } catch (error) {
    if (error instanceof SiteApiError && error.status === 404) return null;
    throw error;
  }
}

/**
 * The working copy: the file's live room when it has changes nobody has saved (its D1 mirror, a
 * second behind at most), else the person's own draft from before the room. Null when neither has
 * anything the site or Git does not.
 */
export async function readDraft(
  db: D1Database,
  project: ProjectRole,
  viewer: Viewer,
  itemId: string,
): Promise<Draft | null> {
  requireCan(project, "read");
  const room = await drizzle(db)
    .select({
      source: rooms.source,
      savedSource: rooms.savedSource,
      baseVersion: rooms.baseVersion,
      updatedAt: rooms.updatedAt,
    })
    .from(rooms)
    .where(and(eq(rooms.projectId, project.id), eq(rooms.itemId, itemId)))
    .get();
  if (room)
    return room.source !== room.savedSource
      ? { source: room.source, baseVersion: room.baseVersion, updatedAt: room.updatedAt }
      : null;
  return readOwnDraft(db, project, viewer, itemId);
}

/** The person's own draft, from before the file's room or for a file nobody has opened since. */
export async function readOwnDraft(
  db: D1Database,
  project: ProjectRole,
  viewer: Viewer,
  itemId: string,
): Promise<Draft | null> {
  requireCan(project, "read");
  const row = await drizzle(db)
    .select({ source: drafts.source, baseVersion: drafts.baseVersion, updatedAt: drafts.updatedAt })
    .from(drafts)
    .where(draftOf(project.id, itemId, viewer.id))
    .get();
  return row ?? null;
}

/** The working copy is private to the person: an Editor may autosave a live post, never send it. The same for a book's files. */
export async function autosave(
  db: D1Database,
  project: ProjectRole,
  viewer: Viewer,
  itemId: string,
  input: { source: string; baseVersion: string | null },
  now = new Date(),
): Promise<Draft> {
  requireCan(project, "edit");
  const updatedAt = now.toISOString();
  await drizzle(db)
    .insert(drafts)
    .values({
      projectId: project.id,
      itemId,
      personId: viewer.id,
      source: input.source,
      baseVersion: input.baseVersion,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: [drafts.projectId, drafts.itemId, drafts.personId],
      set: { source: input.source, baseVersion: input.baseVersion, updatedAt },
    });
  return { source: input.source, baseVersion: input.baseVersion, updatedAt };
}

export async function discardDraft(
  db: D1Database,
  project: ProjectRole,
  viewer: Viewer,
  itemId: string,
) {
  requireCan(project, "edit");
  await drizzle(db)
    .delete(drafts)
    .where(draftOf(project.id, itemId, viewer.id));
}

/**
 * Who wrote a post: the person whose save created it in Carrel, read from the authorship record (the
 * save with no version before it). For each id the newest of its creation and the rename onto it
 * counts, so a rename onto an id that once held another post replaces that post's Author, and a
 * renamed post keeps the Author of the id it was renamed from as that id stood before the rename.
 * null for a post made anywhere else, which then has no Author, only the Owner.
 */
async function itemAuthor(
  db: D1Database,
  projectId: number,
  itemId: string,
): Promise<number | null> {
  const d = drizzle(db);
  let before: { at: string; rowid: number } | null = null;
  for (let id: string | null = itemId, hops = 0; id !== null && hops < 10; hops++) {
    const row:
      | {
          action: string;
          personId: number;
          from: string | null;
          at: string;
          rowid: number;
        }
      | undefined = await d
      .select({
        action: changes.action,
        personId: changes.personId,
        from: changes.renamedFrom,
        at: changes.createdAt,
        rowid: sql<number>`rowid`,
      })
      .from(changes)
      .where(
        and(
          eq(changes.projectId, projectId),
          eq(changes.itemId, id),
          or(
            and(eq(changes.action, "save"), isNull(changes.versionBefore)),
            eq(changes.action, "content-rename"),
          ),
          before ? sql`(${changes.createdAt}, rowid) < (${before.at}, ${before.rowid})` : undefined,
        ),
      )
      .orderBy(desc(changes.createdAt), desc(sql`rowid`))
      .get();
    if (!row) return null;
    if (row.action === "save") return row.personId;
    id = row.from;
    before = { at: row.at, rowid: row.rowid };
  }
  return null;
}

/**
 * Whether this person may change what the public sees of this post: the Owner on any post, an Author
 * on a post they wrote (roles.ts, `mayPublish`). The authorship record is read only for an Author.
 */
export async function mayPublishItem(
  db: D1Database,
  project: ProjectRole,
  viewer: Viewer,
  itemId: string,
): Promise<boolean> {
  if (can(project.role, "publish")) return true;
  if (!can(project.role, "publish_own")) return false;
  return mayPublish(project.role, (await itemAuthor(db, project.id, itemId)) === viewer.id);
}

/**
 * Whether a write changes the public site. Saving changes to a published item does, and to a draft Carrel will
 * publish at its time, so it is a publish, not an edit: an Editor may save drafts only.
 */
function isPublic(action: WriteAction, current: ContentDoc | null, held: Held | null): boolean {
  if (action !== "save") return true;
  return current !== null && (current.status !== "draft" || held?.kind === "publish");
}

export async function writeToSite(
  env: Env,
  project: SiteProject,
  viewer: Viewer,
  itemId: string,
  request:
    | { action: "save"; source: string; expectedVersion: string | null }
    | { action: "publish"; expectedVersion: string; source?: string }
    | { action: "schedule"; expectedVersion: string; publishAt: string; source?: string }
    | { action: "unschedule"; expectedVersion: string }
    | { action: "unpublish"; expectedVersion: string },
  fetcher?: typeof fetch,
  /**
   * The AI client, when the write came through the AI door; the authorship record credits it. keepDraft
   * leaves the person's working draft in place, for a write whose text was not theirs.
   */
  opts: { client?: string; keepDraft?: boolean } = {},
): Promise<WriteOutcome> {
  // Checked twice: before any request, from the role alone, and again against the item's live state
  // and, for an Author, whether they wrote it.
  if (request.action === "save") requireCan(project, "edit");
  else if (!can(project.role, "publish") && !can(project.role, "publish_own")) forbid();
  const client = siteClient(env, project.site, fetcher);
  const current = await readDoc(env, project, itemId, fetcher);
  const held = await heldFor(env.DB, project.id, itemId);
  if (
    isPublic(request.action, current, held) &&
    !(await mayPublishItem(env.DB, project, viewer, itemId))
  )
    forbid();

  // Carrel holds a schedule itself and sends it at its time: the site hears nothing until then.
  if (request.action === "schedule" && !current)
    return { ok: false, reason: "refused", message: "Save the post before scheduling it." };
  if (request.action === "unschedule" && !held)
    return { ok: false, reason: "refused", message: "Nothing is scheduled on this post." };
  if (
    (request.action === "unschedule" ||
      (request.action === "schedule" &&
        (current!.status === "published" || request.source === undefined))) &&
    current!.version !== request.expectedVersion
  )
    return {
      ok: false,
      reason: "conflict",
      currentVersion: current!.version,
      message:
        "The post changed on the site since you opened it. Your text is kept here; merge it with the site's copy, then save.",
    };
  if (request.action === "schedule" && Number.isNaN(Date.parse(request.publishAt)))
    return { ok: false, reason: "refused", message: "Choose the time, with its time zone." };

  // A legal page has its shared sections written in and its date stamped; a page the site keeps public is not taken down.
  const legal = await checkLegalWrite(env.DB, project, itemId, request, current, new Date());
  if (!legal.ok) return { ok: false, reason: "refused", message: legal.message };
  if ("source" in request && request.source !== undefined)
    request = { ...request, source: legal.source };

  // An image with no alt text blocks the text going out: a publish, a
  // schedule, or a save to a post the public sees or will at its time. The refusal names each image. So do the two
  // broken search fields (a share image with no alt text, a canonical that is not a full https address)
  // and a feature image with no alt text that is not marked decorative.
  if (
    request.action === "publish" ||
    request.action === "schedule" ||
    (request.action === "save" && isPublic(request.action, current, held))
  ) {
    const outgoing =
      "source" in request && request.source !== undefined
        ? request.source
        : (current?.source ?? "");
    const refusal =
      missingAltRefusal(outgoing) ??
      searchFieldRefusal(
        outgoing,
        await listedFields(env, project, outgoing, "searchFields", fetcher),
      ) ??
      postFieldRefusal(outgoing, await listedFields(env, project, outgoing, "postFields", fetcher));
    if (refusal) return { ok: false, reason: "refused", message: refusal };
  }

  const changeId = crypto.randomUUID();
  let result;
  try {
    switch (request.action) {
      case "save":
        result = await client.saveDraft(itemId, {
          source: request.source,
          expectedVersion: request.expectedVersion,
          changeId,
        });
        break;
      case "publish":
        result = await client.publish(itemId, {
          expectedVersion: request.expectedVersion,
          changeId,
          source: request.source,
        });
        break;
      case "schedule": {
        // A draft's text goes to the site as its draft now, and is published at the time; a live post's update
        // waits here, since the site serves the live text until then.
        const live = current!.status === "published";
        const sent =
          !live && request.source !== undefined && request.source !== current!.source
            ? await client.saveDraft(itemId, {
                source: request.source,
                expectedVersion: request.expectedVersion,
                changeId,
              })
            : { version: current!.version, status: current!.status };
        await hold(env.DB, project.id, itemId, {
          kind: live ? "update" : "publish",
          publishAt: request.publishAt,
          source: live ? (request.source ?? current!.source) : null,
          personId: viewer.id,
          client: opts.client ?? null,
        });
        result = sent;
        break;
      }
      case "unschedule":
        await release(env.DB, project.id, itemId);
        result = { version: current!.version, status: current!.status };
        break;
      case "unpublish":
        result = await client.unpublish(itemId, {
          expectedVersion: request.expectedVersion,
          changeId,
        });
        break;
    }
  } catch (error) {
    if (error instanceof SiteApiError && error.body?.error === "version-conflict") {
      return {
        ok: false,
        reason: "conflict",
        currentVersion: error.body.currentVersion ?? null,
        message:
          "The post changed on the site since you opened it. Your text is kept here; merge it with the site's copy, then save.",
      };
    }
    // The site's own words for a refusal, a text it cannot take or a write it does not do for this kind.
    if (
      error instanceof SiteApiError &&
      error.body &&
      ["refused", "invalid", "not-implemented"].includes(error.body.error)
    ) {
      return { ok: false, reason: "refused", message: error.body.message };
    }
    logEvent(
      "write.failed",
      { itemId, action: request.action, error: String(error) },
      { level: faultLevel(error) },
    );
    return {
      ok: false,
      reason: "failed",
      message: isRateLimited(error)
        ? "The site has had too many requests this minute. Your text is kept here; try again in a minute."
        : "The site did not accept the write. Your text is kept here.",
    };
  }

  // A publish or an unpublish settles the post: whatever was held for it would undo that at its time.
  if (held && (request.action === "publish" || request.action === "unpublish"))
    await release(env.DB, project.id, itemId);

  // The site has the write: a failed record is logged, not raised, so the caller still sees it saved.
  try {
    await drizzle(env.DB)
      .insert(changes)
      .values({
        id: changeId,
        projectId: project.id,
        itemId,
        personId: viewer.id,
        action: request.action,
        versionBefore: current?.version ?? null,
        versionAfter: result.version,
        client: opts.client ?? null,
      });
  } catch (error) {
    logEvent(
      "write.record-failed",
      { itemId, action: request.action, error: String(error) },
      { level: "error" },
    );
  }

  // The draft is done once its text reached the site; an unpublish sends no text, so it stays.
  if ("source" in request && request.source !== undefined && !opts.keepDraft) {
    await drizzle(env.DB)
      .delete(drafts)
      .where(draftOf(project.id, itemId, viewer.id));
  }

  // The write landed; a failed re-read leaves the index, and a new piece's address, to the next refresh.
  let doc = current;
  let read = false;
  try {
    doc = await client.get(itemId);
    read = true;
    await indexDoc(env.DB, project.id, doc);
  } catch (error) {
    logEvent(
      "index.after-write-failed",
      { itemId, error: String(error) },
      { level: faultLevel(error) },
    );
  }

  // A piece going live is the one event social posts may announce.
  if (request.action === "publish" && result.status === "published" && doc) {
    try {
      await recordPublication(env.DB, project.id, {
        id: itemId,
        title: doc.title,
        // Without the read the title may be the old one: no address has the refresh set both.
        url: publicUrl(env, project.site, read ? doc.path : null),
        summary: summaryFrom(request.source ?? doc.source),
      });
    } catch (error) {
      logEvent("publication.record-failed", { itemId, error: String(error) }, { level: "error" });
    }
  }

  return {
    ok: true,
    action: request.action,
    version: result.version,
    status: result.status,
    changeId,
  };
}

const OWN_DRAFTS = (project: ProjectRole, viewer: Viewer, itemId: string, kind: ItemDraftKind) =>
  and(
    eq(itemDrafts.kind, kind),
    eq(itemDrafts.projectId, project.id),
    eq(itemDrafts.itemId, itemId),
    eq(itemDrafts.personId, viewer.id),
  );

export type ItemDraftKind = (typeof itemDrafts.$inferSelect)["kind"];

export async function listItemDrafts(
  db: D1Database,
  project: ProjectRole,
  viewer: Viewer,
  itemId: string,
  kind: ItemDraftKind,
) {
  requireCan(project, "read");
  return drizzle(db)
    .select()
    .from(itemDrafts)
    .where(OWN_DRAFTS(project, viewer, itemId, kind))
    .orderBy(desc(itemDrafts.createdAt), desc(itemDrafts.id))
    .all();
}

export async function readItemDraft(
  db: D1Database,
  project: ProjectRole,
  viewer: Viewer,
  itemId: string,
  kind: ItemDraftKind,
  id: number,
) {
  requireCan(project, "read");
  const row = await drizzle(db)
    .select()
    .from(itemDrafts)
    .where(and(eq(itemDrafts.id, id), OWN_DRAFTS(project, viewer, itemId, kind)))
    .get();
  if (!row) throw new Response("Not found", { status: 404 });
  return row;
}
