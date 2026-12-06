// The editor page's loader: the post as the site holds it, the person's draft, the shared room, the checks and everything the
// screen shows. The action that handles its buttons is page-actions.server.ts; the screen is routes/editor.tsx.

import { itemFindings, listAiDrafts } from "~/lib/ai.server";
import { lastAiPublication, publishedByLine } from "~/lib/ai-publish.server";
import { roomNames } from "~/lib/comments.server";
import { listTranscriptDrafts } from "~/lib/transcripts.server";
import { mayPublishItem, readDoc, readDraft } from "~/lib/content.server";
import { getEnv, getViewer } from "~/lib/context";
import { listRevisions, readRevision } from "~/lib/history.server";
import { mergePlan, type MergePlan } from "capsomer/behavior/draft-compare";
import { sha256Hex } from "@dustinedwards/site-runtime/encoding";
import { type PostField, type SearchField } from "@dustinedwards/site-api/frontmatter";
import { listSections } from "~/lib/legal.server";
import { lastSentDoc } from "~/lib/google/send-docs.server";
import { isConnected } from "~/lib/google/oauth.server";
import { pageStats } from "~/lib/google/search-console.server";
import { searchItems, sitePaths } from "~/lib/index.server";
import { requireSiteProject } from "~/lib/projects.server";
import type { RoomViewer } from "@dustinedwards/site-runtime/doc-room";
import { can } from "~/lib/roles";
import {
  openRoom,
  roomPath,
  editorsSincePublish,
  siteCoauthors,
  withOthers,
} from "~/lib/rooms.server";
import { heldFor } from "~/lib/schedules.server";
import { siteClient, siteConnection, projectHead, SiteNotConnected } from "~/lib/sites.server";
import { siteBinderTree } from "~/lib/writing/binder";
import type { RouterContextProvider } from "react-router";

/** The editor shows the newest revisions; the history page lists them all. */
const HISTORY_SHOWN = 8;

/**
 * The merge of the room's unsaved text with the site's newer copy, over the site's own revision of the
 * version the room started from (null when the site no longer holds it). `from` is the room's text as
 * a hash, so the merge is refused if anyone typed after it was read.
 */
export async function mergeOf(
  env: Env,
  project: Parameters<typeof readRevision>[1],
  itemId: string,
  room: { markdown: string; version: string | null },
  site: { source: string; version: string },
): Promise<{ plan: MergePlan; from: string; fromVersion: string; siteVersion: string }> {
  const base = room.version ? await readRevision(env, project, itemId, room.version) : null;
  return {
    plan: mergePlan(room.markdown, site.source, base),
    from: await sha256Hex(room.markdown),
    fromVersion: room.version ?? "",
    siteVersion: site.version,
  };
}

export async function loadEditor({
  params,
  context,
}: {
  params: { project: string; item: string };
  context: Readonly<RouterContextProvider>;
}) {
  const env = getEnv(context);
  const viewer = getViewer(context);
  const project = await requireSiteProject(env.DB, viewer, params.project, "read");
  const itemId = params.item;

  let doc = null;
  let siteError: string | null = null;
  try {
    doc = await readDoc(env, project, itemId);
  } catch (error) {
    siteError =
      error instanceof SiteNotConnected
        ? error.detail
        : "The site did not answer, so this shows your Carrel draft only.";
  }
  // An item that exists only as an AI draft is still the person's to open: the list shows it.
  const aiDrafts = await listAiDrafts(env.DB, project, viewer, itemId);
  const transcriptDrafts = await listTranscriptDrafts(env.DB, project, viewer, itemId);
  if (
    !doc &&
    !siteError &&
    aiDrafts.length === 0 &&
    !(await readDraft(env.DB, project, viewer, itemId))
  )
    throw new Response("Not found", { status: 404 });
  // Everyone on the item works in its room. A site that did not answer leaves a room not started yet
  // unstarted, and the page read only.
  const opened = await openRoom(env, project, viewer, itemId, {
    dialect: "site",
    current: doc ? { source: doc.source, version: doc.version } : null,
    unknown: Boolean(siteError),
  });
  // The site moved on under unsaved text: someone who may edit merges the two before the next save.
  const merge =
    opened?.behind && doc && can(project.role, "edit")
      ? await mergeOf(
          env,
          project,
          itemId,
          { markdown: opened.source, version: opened.version },
          doc,
        )
      : null;
  const roomViewer: RoomViewer = {
    id: viewer.id,
    name: viewer.name || viewer.email,
    access: can(project.role, "edit") ? "edit" : "suggest",
    ...(project.role === "owner" ? { deletesAny: true } : {}),
  };

  // The site's revisions of this item, for the History panel. A site that does not answer leaves the
  // panel saying so, never the editor failing.
  let revisions: Awaited<ReturnType<typeof listRevisions>> = null;
  let historyError: string | null = null;
  if (doc) {
    try {
      revisions = await listRevisions(env, project, itemId);
    } catch (error) {
      historyError =
        error instanceof SiteNotConnected
          ? error.detail
          : "The site did not answer, so its history is not shown.";
    }
  }

  const [targets, flags, aiPublished, sentDoc, googleConnected, search, sections, canPublish] =
    await Promise.all([
      searchItems(env.DB, project.id, {}),
      itemFindings(env.DB, project, itemId),
      lastAiPublication(env.DB, project, itemId),
      lastSentDoc(env.DB, project, itemId),
      can(project.role, "send_external") ? isConnected(env.DB, viewer) : Promise.resolve(false),
      pageStats(env, project, doc?.path ?? null),
      listSections(env.DB),
      // The Owner publishes any post; an Author only one they wrote (roles.ts).
      mayPublishItem(env.DB, project, viewer, itemId),
    ]);
  // Images go in only for someone who may edit, and only on a site with a media library. A site that
  // does not answer leaves the editor without them rather than failing the page.
  let mediaAccept: string | null = null;
  let searchFields: SearchField[] = [];
  let postFields: PostField[] = [];
  // What Carrel holds for the post: a draft's publish, or a live post's waiting update, which its Author can reopen.
  const held = doc ? await heldFor(env.DB, project.id, itemId) : null;
  const publishHeld = doc?.status === "draft" && held?.kind === "publish" ? held : null;
  const pendingUpdate =
    doc?.status === "published" && held?.kind === "update"
      ? { publishAt: held.publishAt, source: held.source ?? "" }
      : null;
  if ((can(project.role, "edit") || canPublish) && !siteError) {
    try {
      const { capabilities } = await siteClient(env, project.site).meta();
      mediaAccept =
        can(project.role, "edit") && capabilities.media
          ? (capabilities.mediaUpload?.types.join(",") ?? null)
          : null;
      searchFields = capabilities.searchFields ?? [];
      postFields = capabilities.postFields ?? [];
    } catch {
      mediaAccept = null;
    }
  }
  const coauthors = revisions
    ? await siteCoauthors(env.DB, project.id, itemId)
    : new Map<string, string[]>();
  // Named in the publish confirmation: everyone who edited since the last publish.
  const editors = canPublish ? await editorsSincePublish(env, project, itemId) : [];
  const paths = sitePaths(targets);
  const connection = siteConnection(env, project.site);
  const linkTargets: { href: string; title: string; state: "published" | "scheduled" | "draft" }[] =
    targets
      .filter((t) => t.itemId !== itemId && paths.has(t.itemId))
      .map((t) => ({ href: paths.get(t.itemId)!, title: t.title || t.itemId, state: t.status }));

  return {
    project: {
      ...projectHead(project),
      siteId: project.site,
    },
    itemId,
    binder: siteBinderTree(targets, `/p/${project.slug}`),
    canEdit: can(project.role, "edit") && opened !== null,
    media: mediaAccept
      ? { endpoint: `/p/${encodeURIComponent(project.slug)}/media/api`, accept: mediaAccept }
      : null,
    canPublish,
    editors,
    // Dismissing a flag clears it for publish on any post, so it stays the Owner's.
    canDismiss: can(project.role, "publish"),
    scheduleError: held?.error ?? null,
    searchFields,
    postFields,
    pendingUpdate,
    title: doc?.title ?? "",
    kind: doc?.kind ?? null,
    status: publishHeld ? ("scheduled" as const) : (doc?.status ?? null),
    path: doc?.path ?? null,
    everPublished: Boolean(doc?.publishedAt),
    publishedAt: doc?.publishedAt ?? null,
    liveUrl:
      doc?.path && connection.state === "connected"
        ? new URL(doc.path, connection.origin).href
        : null,
    // For the search and sharing preview: the site's origin, and the post's address, or the one its published siblings show.
    origin: connection.state === "connected" ? connection.origin : null,
    address: doc?.path ?? paths.get(itemId) ?? null,
    publishAt: publishHeld?.publishAt ?? null,
    version: doc?.version ?? null,
    source: opened?.source ?? doc?.source ?? "",
    baseVersion: opened ? opened.version : (doc?.version ?? null),
    unsaved: opened?.unsaved ?? false,
    ownDraft: opened?.ownDraft ?? null,
    // The site moved on since the room's copy was started: saving it would be refused as stale.
    behind: opened?.behind ?? false,
    merge,
    room: opened
      ? {
          path: roomPath("p", project.slug, itemId),
          viewer: roomViewer,
          names: await roomNames(env.DB, project.id),
        }
      : null,
    siteError,
    revisions: revisions
      ? revisions.slice(0, HISTORY_SHOWN).map((r) => ({
          version: r.version,
          at: r.at,
          author: withOthers(r.author, coauthors.get(r.version)),
          message: r.message,
        }))
      : null,
    revisionCount: revisions?.length ?? 0,
    historyError,
    linkTargets,
    sections: sections.map((s) => ({ key: s.key, title: s.title })),
    flags,
    aiDrafts,
    transcriptDrafts,
    aiPublished: aiPublished
      ? {
          line: publishedByLine(aiPublished.client, aiPublished.person),
          at: aiPublished.publishedAt,
        }
      : null,
    canSend: can(project.role, "send_external"),
    googleConnected,
    sentDoc: sentDoc ? { url: sentDoc.url, at: sentDoc.createdAt } : null,
    search: search
      ? {
          clicks: search.clicks,
          impressions: search.impressions,
          position: Math.round(search.position * 10) / 10,
          start: search.startDate,
          end: search.endDate,
        }
      : null,
  };
}

/** What the editor page's loader gives the screen. */
export type EditorData = Awaited<ReturnType<typeof loadEditor>>;
