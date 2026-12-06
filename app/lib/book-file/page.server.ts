// The book file page's loader: the file as Git holds it, the person's draft, the shared room, the checks and what the screen shows.
// The action that handles its buttons is page-actions.server.ts; the screen is routes/book.file.tsx.

import {
  bookRepo,
  indexedFile,
  listFiles,
  listFindings,
  requireBookFile,
} from "~/lib/books.server";
import { listAiDraftSources } from "~/lib/ai.server";
import { readDocLink } from "~/lib/google/book-docs.server";
import { GOOGLE_DOC } from "~/lib/google/docs.server";
import { listManuscripts } from "~/lib/google/drive.server";
import { roomNames } from "~/lib/comments.server";
import { readDraft } from "~/lib/content.server";
import type { RoomViewer } from "@dustinedwards/site-runtime/doc-room";
import { getEnv, getViewer } from "~/lib/context";
import { parseFile } from "~/lib/novels/frontmatter";
import { fileKindOf, labelFor, TEMPLATES, titleFromSegment } from "~/lib/novels/layout";
import { can } from "~/lib/roles";
import { openRoom, roomPath } from "~/lib/rooms.server";
import { binderTree } from "~/lib/writing/binder";
import { errorMessage } from "@dustinedwards/site-runtime/log";
import type { RouterContextProvider } from "react-router";

function starter(path: string, name: string | null, bookName: string): string {
  const kind = fileKindOf(path);
  const fallback = titleFromSegment(path.split("/").pop()!.replace(/\.md$/, ""));
  if (kind === "scene") return TEMPLATES.scene("");
  if (kind === "character" || kind === "place" || kind === "rule")
    return TEMPLATES[kind](name?.trim() || fallback);
  if (kind === "book")
    return ["---", `title: ${bookName}`, "author:", "language: en", "---", "", ""].join("\n");
  return `# ${fallback}\n\n`;
}

export async function loadBookFile({
  params,
  request,
  context,
}: {
  params: { project?: string; "*"?: string };
  request: Request;
  context: Readonly<RouterContextProvider>;
}) {
  const env = getEnv(context);
  const viewer = getViewer(context);
  const { project, path } = await requireBookFile(env.DB, viewer, params, "read");

  const { repo, detail } = bookRepo(env);
  let git: { source: string; sha: string } | null = null;
  let gitError: string | null = null;
  if (repo) {
    try {
      git = await repo.read(`${project.book}/${path}`);
    } catch (error) {
      gitError = `Git did not answer (${errorMessage(error)}), so this shows Carrel's index.`;
    }
  }
  // Without Git, the index's copy stands in, read-only for saving but fine for reading.
  const file = git ?? (!repo || gitError ? await indexedFile(env.DB, project, path) : null);
  const canEdit = can(project.role, "edit");
  const fresh = !file && !(await readDraft(env.DB, project, viewer, path));
  if (fresh && !canEdit) throw new Response("Not found", { status: 404 });

  // Everyone on the book works on the file in its room, started the first time from Git (or the
  // index standing in for it), or from the template for a new file.
  const opened = await openRoom(env, project, viewer, path, {
    dialect: "plain",
    current: file ? { source: file.source, version: file.sha } : null,
    starter: starter(path, new URL(request.url).searchParams.get("name"), project.name),
  });
  const roomViewer: RoomViewer = {
    id: viewer.id,
    name: viewer.name || viewer.email,
    access: canEdit ? "edit" : "suggest",
    ...(project.role === "owner" ? { deletesAny: true } : {}),
  };

  const kind = fileKindOf(path);
  const source = opened?.source ?? file?.source ?? "";

  const indexed = await listFiles(env.DB, project);
  let bible: { path: string; name: string; kind: string; body: string }[] = [];
  if (kind === "scene") {
    const { data } = parseFile(source);
    const names = [
      data.pov,
      data.location,
      ...(Array.isArray(data.characters) ? data.characters : []),
    ]
      .filter((n): n is string => typeof n === "string" && n.trim() !== "")
      .map((n) => n.trim().toLowerCase());
    const matched = indexed.flatMap(({ path, kind, meta }) => {
      if (meta.kind === "rule") return [{ path, kind, name: meta.entry.name }];
      if (meta.kind !== "character" && meta.kind !== "place") return [];
      const hit = [meta.entry.name, ...meta.entry.aliases].some((n) =>
        names.includes(n.toLowerCase()),
      );
      return hit ? [{ path, kind, name: meta.entry.name }] : [];
    });
    bible = await Promise.all(
      matched.map(async (m) => ({
        ...m,
        body: parseFile((await indexedFile(env.DB, project, m.path))?.source ?? "")
          .body.trim()
          .slice(0, 600),
      })),
    );
  }

  const docs =
    viewer.isOwner && canEdit && opened
      ? (await listManuscripts(env.DB, viewer))
          .filter((m) => m.mimeType === GOOGLE_DOC)
          .map((m) => ({ id: m.fileId, name: m.name, url: m.webViewLink }))
      : null;
  const link = docs ? await readDocLink(env.DB, project.id, path) : null;

  return {
    project: { slug: project.slug, name: project.name, book: project.book },
    docs,
    docLink: link
      ? {
          id: link.docId,
          name: docs?.find((d) => d.id === link.docId)?.name ?? "the Doc",
          url: docs?.find((d) => d.id === link.docId)?.url ?? null,
          syncedAt: link.syncedAt,
        }
      : null,
    path,
    kind,
    label: labelFor(path),
    canEdit,
    canPublish: can(project.role, "publish"),
    connected: repo !== null,
    connectionDetail: detail ?? gitError,
    source,
    baseVersion: opened?.version ?? file?.sha ?? null,
    version: git?.sha ?? file?.sha ?? null,
    unsaved: opened?.unsaved ?? false,
    ownDraft: opened?.ownDraft ?? null,
    // Git moved on since the room's copy was started: saving it would be refused as stale.
    behind: opened?.behind ?? false,
    room: opened
      ? {
          path: roomPath("b", project.slug, path),
          viewer: roomViewer,
          names: await roomNames(env.DB, project.id),
        }
      : null,
    findings: await listFindings(env.DB, project, { path }),
    problems: parseFile(source).problems,
    bible,
    binder: binderTree(indexed, `/b/${project.slug}`),
    // AI drafts an AI session saved beside this person's own, with their text: never committed.
    aiDrafts: await listAiDraftSources(env.DB, project, viewer, path),
  };
}

/** What Google or the Docs rules refused, to say on the page; anything else is a fault and goes on up. */

/** What the book file page's loader gives the screen. */
export type BookFileData = Awaited<ReturnType<typeof loadBookFile>>;
