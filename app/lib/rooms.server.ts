// The browser door's side of live co-editing: opening a file's room for a page, the WebSocket into it, and saving from it.
// The room itself is workers/doc-room.ts.
//
// A page's loader opens the room before it renders: the first time anyone opens the file, the room starts from the opener's
// own earlier draft if they have one, else from what the site or Git holds. After that the room is the working copy for
// everyone. When the site or Git moved on and nobody has unsaved changes in the room, the room follows; with unsaved changes
// it stays, and the page says it is behind.
//
// A save takes the room's text at that moment, never the browser's, checked against the room's version. After the write the
// room is told the new version, and everyone who had a hand in the text goes into the authorship record.

import { docRoomOf } from "~/lib/bindings.server";
import { viewerRequest, type ReplaceInput } from "@dustinedwards/site-runtime/doc-room";
import { getServerByName } from "partyserver";
import { chunked, inList, rowsPerInsert } from "@dustinedwards/site-runtime/d1";
import { and, desc, eq, gt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { changeContributors, changes, drafts, people, rooms } from "~/db/schema";
import { roomSchema, suggestions, type JsonDoc } from "capsomer/behavior/collab-editor";
import type { Dialect } from "capsomer/behavior/rich-editor";
import { draftOf } from "~/lib/content.server";
import { requireCan, type Viewer } from "~/lib/people.server";
import { can, type Role } from "~/lib/roles";
import { roomName, roomViewer } from "~/lib/editor/room-protocol";

type Where = { id: number; role: Role };

function stub(env: Pick<Env, "DOC_ROOM">, projectId: number, itemId: string) {
  return getServerByName(docRoomOf(env), roomName(projectId, itemId));
}

export type OpenRoom = {
  /** The shared text now, as a save would write it. */
  source: string;
  /** The version the shared text started from: what a save is checked against. */
  version: string | null;
  /** Someone has changes in the room that are not saved to the site or Git. */
  unsaved: boolean;
  /** The site or Git holds a newer version than the room started from, and the room has unsaved changes. */
  behind: boolean;
  /** People connected now, before this page joins. */
  people: number;
  /** The opener's own draft from before the room, when the room had already started from something else. */
  ownDraft: { source: string; updatedAt: string } | null;
};

/**
 * The room for one file, ready for an editor to join. The first time, it starts from the opener's own
 * earlier draft, else `current`, what the site or Git holds now (null for a new file), else `starter`.
 * `unknown`: the site or Git did not answer, so a room not started yet is not started from nothing,
 * and the answer is null.
 */
export async function openRoom(
  env: Env,
  project: Where,
  viewer: Viewer,
  itemId: string,
  input: {
    dialect: Dialect;
    current: { source: string; version: string } | null;
    starter?: string;
    unknown?: boolean;
  },
): Promise<OpenRoom | null> {
  const room = await stub(env, project.id, itemId);
  let status = await room.status();
  // Only someone who may edit brings a draft in; a Reader opens the file as it stands.
  const draft = can(project.role, "edit")
    ? await drizzle(env.DB)
        .select({
          source: drafts.source,
          baseVersion: drafts.baseVersion,
          updatedAt: drafts.updatedAt,
        })
        .from(drafts)
        .where(draftOf(project.id, itemId, viewer.id))
        .get()
    : undefined;
  let ownDraft: OpenRoom["ownDraft"] = null;
  if (!status.seeded) {
    const own = draft ?? null;
    if (!own && input.unknown) return null;
    const start = own
      ? { markdown: own.source, version: own.baseVersion }
      : input.current
        ? { markdown: input.current.source, version: input.current.version }
        : { markdown: input.starter ?? "", version: null };
    // A draft, or a new file's template, is unsaved work: the room's last saved text is what the site or Git holds.
    const seeded = await room.seed({
      ...start,
      dialect: input.dialect,
      ...(own || !input.current ? { saved: input.current?.source ?? "" } : {}),
    });
    // Someone else may have seeded first, and then this person's draft was not taken in: it stays, and is offered as the draft.
    if (own && seeded)
      await drizzle(env.DB)
        .delete(drafts)
        .where(draftOf(project.id, itemId, viewer.id));
    status = await room.status();
    if (own && !seeded && own.source !== status.markdown)
      ownDraft = { source: own.source, updatedAt: own.updatedAt };
  } else if (draft && draft.source !== status.markdown) {
    ownDraft = { source: draft.source, updatedAt: draft.updatedAt };
  }
  let unsaved = status.markdown !== status.meta.saved;
  const moved = input.current !== null && status.meta.version !== input.current.version;
  if (moved && !unsaved && input.current) {
    // Nothing would be lost: the room takes the newer version, unless someone just changed it.
    await room.replace({
      markdown: input.current.source,
      version: input.current.version,
      by: "the site",
      expectedVersion: status.meta.version,
    });
    status = await room.status();
    unsaved = status.markdown !== status.meta.saved;
  }
  return {
    source: status.markdown,
    version: status.meta.version,
    unsaved,
    behind: input.current !== null && status.meta.version !== input.current.version,
    people: status.people,
    ownDraft,
  };
}

/** Whether anyone has opened the file for live editing yet (its room keeps a copy in D1 from then on). */
export async function hasRoom(db: D1Database, projectId: number, itemId: string): Promise<boolean> {
  const row = await drizzle(db)
    .select({ itemId: rooms.itemId })
    .from(rooms)
    .where(and(eq(rooms.projectId, projectId), eq(rooms.itemId, itemId)))
    .get();
  return Boolean(row);
}

/**
 * What a file's room holds that no one has saved: `unsaved` text, and `suggestions` still open. Both
 * live only in the room, so a write that goes around it (an import, a rename, a move) would strand them.
 * A file nobody has opened has neither.
 */
export async function roomWork(
  env: Pick<Env, "DB" | "DOC_ROOM">,
  project: Where,
  itemId: string,
): Promise<{ unsaved: boolean; suggestions: number }> {
  if (!(await hasRoom(env.DB, project.id, itemId))) return { unsaved: false, suggestions: 0 };
  const room = await stub(env, project.id, itemId);
  const status = await room.status();
  if (!status.seeded) return { unsaved: false, suggestions: 0 };
  const text = await room.json();
  let open = 0;
  if (text !== null)
    for (const runs of suggestions(roomSchema(), JSON.parse(text) as JsonDoc).values())
      open += new Set(runs.map((r) => r[1])).size;
  return { unsaved: status.markdown !== status.meta.saved, suggestions: open };
}

/**
 * Replaces the room's whole text for everyone. Takes edit: Discard, the site's version, an AI draft, a draft from
 * before the room, an import. A Google Doc brought in gives `doc`, the editor's JSON with its suggestions, and
 * `threads`, its comments (lib/google/book-docs.server.ts).
 */
export async function replaceRoom(
  env: Env,
  project: Where,
  viewer: Viewer,
  itemId: string,
  input: Pick<ReplaceInput, "markdown" | "version" | "unsaved" | "doc" | "threads">,
): Promise<void> {
  requireCan(project, "edit");
  const room = await stub(env, project.id, itemId);
  if (!(await room.replace({ ...input, by: viewer.name || viewer.email })))
    throw new Response("Open the file before replacing its text.", { status: 409 });
}

/**
 * A merge of the room's text with the site's newer copy: the merged text goes in for everyone, standing
 * on the site's version, so the next save goes through. Refused (false) when anyone typed since the
 * merge was read, or the room moved on, so nothing typed is lost: the page shows the merge again.
 */
export async function mergeRoom(
  env: Env,
  project: Where,
  viewer: Viewer,
  itemId: string,
  input: {
    from: { markdown: string; version: string | null };
    site: { source: string; version: string };
    merged: string;
  },
): Promise<boolean> {
  requireCan(project, "edit");
  const room = await stub(env, project.id, itemId);
  return room.replace({
    markdown: input.merged,
    version: input.site.version,
    by: viewer.name || viewer.email,
    expectedVersion: input.from.version,
    expectedMarkdown: input.from.markdown,
    saved: input.site.source,
  });
}

/** The room's text and the version it stands on, now. */
export async function roomText(
  env: Env,
  project: Where,
  itemId: string,
): Promise<{ markdown: string; version: string | null }> {
  const snap = await (await stub(env, project.id, itemId)).snapshot();
  return { markdown: snap.markdown, version: snap.version };
}

/** The room's document as the editor's JSON, suggestions and all, or null before anyone opened the file. */
export async function roomDocument(
  env: Env,
  project: Where,
  itemId: string,
): Promise<JsonDoc | null> {
  const text = await (await stub(env, project.id, itemId)).json();
  return text === null ? null : (JSON.parse(text) as JsonDoc);
}

/** The room's version now, for a write that sends no text (unpublish, unschedule). */
export async function roomVersion(
  env: Env,
  project: Where,
  itemId: string,
): Promise<string | null> {
  return (await (await stub(env, project.id, itemId)).snapshot()).version;
}

/** After a write that sent no text: the site's new version and text, for the room to take if nothing else changed. */
export async function rebaseRoom(
  env: Env,
  project: Where,
  itemId: string,
  now: { version: string; source: string },
): Promise<void> {
  await (await stub(env, project.id, itemId)).rebase(now);
}

type Written = { ok: true; version: string; changeId: string } | { ok: false };

/**
 * Saves the room's text through `write`, which sends it with the room's version (site-api's
 * expectedVersion, or Git's sha) and says what happened; `others` is whether anyone besides the
 * person saving changed the text since the last save. On success the room takes the new version,
 * and every person who changed the text before it was taken is recorded beside the change.
 */
export async function saveRoom<T extends Written>(
  env: Env,
  project: Where,
  viewer: Viewer,
  itemId: string,
  write: (source: string, expectedVersion: string | null, others: boolean) => Promise<T>,
): Promise<T> {
  const room = await stub(env, project.id, itemId);
  const snap = await room.snapshot();
  // An empty room is not an empty file: nothing is written until the file has been opened.
  if (!snap.seeded) throw new Response("Open the file before saving it.", { status: 409 });
  const result = await write(
    snap.markdown,
    snap.version,
    snap.contributors.some((id) => id !== viewer.id),
  );
  if (!result.ok) return result;
  const credited = await room.saved({
    version: result.version,
    markdown: snap.markdown,
    snapshotAt: snap.at,
  });
  const ids = [...new Set([viewer.id, ...credited])];
  // D1 binds at most 100 values a statement: two columns a row, so rowsPerInsert(2) rows an insert.
  const db = drizzle(env.DB);
  const inserts = chunked(ids, rowsPerInsert(2)).map((part) =>
    db
      .insert(changeContributors)
      .values(part.map((personId) => ({ changeId: result.changeId, personId })))
      .onConflictDoNothing(),
  );
  if (inserts.length) await db.batch(inserts as [(typeof inserts)[0], ...typeof inserts]);
  return result;
}

/**
 * Who had a hand in each save besides the person who pressed Save, by change id: the names the
 * history shows as "with ...".
 */
export async function coauthorsOf(
  db: D1Database,
  saves: { changeId: string; saver: number }[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (saves.length === 0) return out;
  const saver = new Map(saves.map((s) => [s.changeId, s.saver]));
  const rows = await drizzle(db)
    .select({
      changeId: changeContributors.changeId,
      id: people.id,
      name: people.name,
      email: people.email,
    })
    .from(changeContributors)
    .innerJoin(people, eq(people.id, changeContributors.personId))
    .where(
      inList(
        changeContributors.changeId,
        saves.map((s) => s.changeId),
      ),
    )
    .all();
  for (const r of rows)
    if (r.id !== saver.get(r.changeId))
      out.set(r.changeId, [...(out.get(r.changeId) ?? []), r.name || r.email]);
  return out;
}

/**
 * Everyone who edited a post since its last publish, for the publish confirmation: whoever pressed
 * Save, everyone credited beside them (`change_contributors`), and whoever has typed in the room since
 * the last save, whom the publish will credit. Before any publish, everyone who ever edited it.
 */
export async function editorsSincePublish(
  env: Env,
  project: Where,
  itemId: string,
): Promise<string[]> {
  const db = drizzle(env.DB);
  const mine = and(eq(changes.projectId, project.id), eq(changes.itemId, itemId));
  const last = await db
    .select({ at: changes.createdAt })
    .from(changes)
    .where(and(mine, eq(changes.action, "publish")))
    .orderBy(desc(changes.createdAt))
    .limit(1)
    .get();
  const saves = await db
    .select({ id: changes.id, saver: changes.personId })
    .from(changes)
    .where(
      and(
        mine,
        inList(changes.action, ["save", "schedule"]),
        last ? gt(changes.createdAt, last.at) : undefined,
      ),
    )
    .orderBy(changes.createdAt)
    .all();
  const credited = new Map<string, number[]>();
  const rows = saves.length
    ? await db
        .select({ changeId: changeContributors.changeId, id: changeContributors.personId })
        .from(changeContributors)
        .where(
          inList(
            changeContributors.changeId,
            saves.map((s) => s.id),
          ),
        )
        .all()
    : [];
  for (const r of rows) credited.set(r.changeId, [...(credited.get(r.changeId) ?? []), r.id]);
  const typing = (await (await stub(env, project.id, itemId)).snapshot()).contributors;
  const ids = [
    ...new Set([...saves.flatMap((s) => [s.saver, ...(credited.get(s.id) ?? [])]), ...typing]),
  ];
  if (ids.length === 0) return [];
  const named = new Map(
    (
      await db
        .select({ id: people.id, name: people.name, email: people.email })
        .from(people)
        .where(inList(people.id, ids))
        .all()
    ).map((r) => [r.id, r.name || r.email]),
  );
  return ids.flatMap((id) => named.get(id) ?? []);
}

/** A save's author with the others who wrote its text: "Dustin with Ana, Ben". */
export const withOthers = (author: string, others: string[] | undefined) =>
  others?.length ? `${author} with ${others.join(", ")}` : author;

/** The same for a post's revisions on its site, by the version each save made. */
export async function siteCoauthors(
  db: D1Database,
  projectId: number,
  itemId: string,
): Promise<Map<string, string[]>> {
  const saves = await drizzle(db)
    .select({ changeId: changes.id, saver: changes.personId, version: changes.versionAfter })
    .from(changes)
    .where(and(eq(changes.projectId, projectId), eq(changes.itemId, itemId)))
    .all();
  const others = await coauthorsOf(db, saves);
  return new Map(
    saves.flatMap((s) =>
      s.version && others.has(s.changeId) ? [[s.version, others.get(s.changeId)!] as const] : [],
    ),
  );
}

/**
 * The AI client that made each save on a post's site, by the version it made: the history shows
 * "Dustin via Grok Bot". The change record keeps the person who authorized the write and the client's
 * name from its consent screen; a save from the browser has no client.
 */
export async function siteClients(
  db: D1Database,
  projectId: number,
  itemId: string,
): Promise<Map<string, string>> {
  const rows = await drizzle(db)
    .select({ version: changes.versionAfter, client: changes.client })
    .from(changes)
    .where(and(eq(changes.projectId, projectId), eq(changes.itemId, itemId)))
    .all();
  return new Map(
    rows.flatMap((r) => (r.version && r.client ? [[r.version, r.client] as const] : [])),
  );
}

/** A save's author with the AI client that sent it: "Dustin via Grok Bot". */
export const viaClient = (author: string, client: string | undefined) =>
  client ? `${author} via ${client}` : author;

/** The path a page's editor connects to: /collab/p/<project>/<post> or /collab/b/<book>/<file path>. */
export function roomPath(kind: "p" | "b", slug: string, itemId: string): string {
  return `/collab/${kind}/${encodeURIComponent(slug)}/${itemId.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * The WebSocket into a room, for the browser door: the person's role on the project decides what the
 * connection may do, and the room is told who they are in a header only this code sets.
 */
export async function connectRoom(
  request: Request,
  env: Env,
  viewer: Viewer,
  find: (kind: "p" | "b", slug: string) => Promise<Where>,
): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
    return new Response("Expected a WebSocket", { status: 426 });
  const match = /^\/collab\/(p|b)\/([^/]+)\/(.+)$/.exec(new URL(request.url).pathname);
  if (!match) return new Response("Not found", { status: 404 });
  const [, kind, slug, rest] = match as unknown as [string, "p" | "b", string, string];
  const itemId = rest.split("/").map(decodeURIComponent).join("/");
  const project = await find(kind, decodeURIComponent(slug));
  const who = roomViewer({ id: viewer.id, name: viewer.name || viewer.email }, project.role);
  if (!who) return new Response("Forbidden", { status: 403 });
  const room = await stub(env, project.id, itemId);
  return room.fetch(
    viewerRequest(new Request(request.url, { method: "GET", headers: request.headers }), who),
  );
}
