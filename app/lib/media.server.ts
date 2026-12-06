// The media library over the site API's media group, through the content kit (site-api's admin half): Carrel and every
// site's own admin run the same loader and intents, and the screen is Capsomer's MediaLibrary. Files stay in the site's own
// storage; the site's reference check decides every delete.
//
// Roles, as the kit reads them from Carrel's: a Reader browses; an Editor also uploads, imports, edits metadata and moves
// files to the trash and back (all reversible); only the Owner deletes for good, empties the trash, or changes a file's
// bytes under its address (each changes every page that shows it). The kit refuses a step the person may not take before
// the site hears anything. The site's model suggests tags and alt text only when asked, and each suggestion is applied
// only when the person accepts it: nothing the model says is written unasked.

import {
  runMediaIntent,
  type ContentSource,
  type IntentResult,
} from "@dustinedwards/site-api/admin";
import { SiteApiError } from "@dustinedwards/site-api/client";
import { bareType, CROPPABLE } from "capsomer/behavior/media";
import { chunked, rowsPerInsert } from "@dustinedwards/site-runtime/d1";
import { timedFetch } from "@dustinedwards/site-runtime/http";
import { drizzle } from "drizzle-orm/d1";

import { changes } from "~/db/schema";
import type { Viewer } from "~/lib/people.server";
import { answer, kitBase } from "~/lib/kit.server";
import { requireSiteProject, type SiteProject } from "~/lib/projects.server";
import { siteClient, siteUnreachable } from "~/lib/sites.server";
import { absoluteUrl } from "@drdustinedwards/site-helpers/head";

/** The authorship record's action for each kind the kit records. */
const ACTIONS: Record<string, (typeof changes.$inferInsert)["action"]> = {
  "media-upload": "media-upload",
  "media-delete": "media-delete",
  "media-alt": "media-alt",
  "media-tags": "media-tags",
  "media-tag-add": "media-tags",
  "media-tag-remove": "media-tags",
  "media-trash": "media-trash",
  "media-restore": "media-restore",
  "media-focus": "media-focus",
  "media-caption": "media-caption",
  "media-replace": "media-replace",
  "media-import": "media-import",
  "media-credit": "media-credit",
  "media-transform": "media-transform",
  "media-revert": "media-revert",
  "media-resize": "media-resize",
};

export function usageHref(slug: string, use: { type: string; id: string }): string {
  return use.type === "post"
    ? `/p/${encodeURIComponent(slug)}/e/${encodeURIComponent(use.id)}`
    : "";
}

/**
 * One site's media, as the content kit reads and writes it for this person. Every action the site
 * carried out is one row in the authorship record, under the change id Carrel sent the site, so the
 * two histories join; a refused action writes nothing.
 */
export function mediaSource(
  env: Env,
  project: SiteProject,
  viewer: Viewer,
  fetcher?: typeof fetch,
): ContentSource {
  return {
    ...kitBase(env, project),
    client: siteClient(env, project.site, fetcher),
    editorHref: (id) => usageHref(project.slug, { type: "post", id }),
    async record({ kind, ids, changeId }) {
      const action = ACTIONS[kind];
      if (!action) return;
      // A bulk action names any number of items; D1 binds at most 100 values a statement, five a row here,
      // so the rows go in slices, all in one batch (one transaction).
      const db = drizzle(env.DB);
      const inserts = chunked(ids, rowsPerInsert(5)).map((part) =>
        db.insert(changes).values(
          part.map((itemId) => ({
            id: ids.length === 1 ? changeId : `${changeId}:${itemId}`,
            projectId: project.id,
            itemId,
            personId: viewer.id,
            action,
          })),
        ),
      );
      if (inserts.length) await db.batch(inserts as [(typeof inserts)[0], ...typeof inserts]);
    },
  };
}

/** The library source of the project a session names, once it may at least read the project. */
async function mediaSourceFor(env: Env, viewer: Viewer, slug: string, fetcher?: typeof fetch) {
  const project = await requireSiteProject(env.DB, viewer, slug, "read");
  return mediaSource(env, project, viewer, fetcher);
}

/**
 * A file's bytes, read from where the site serves it, for the crop editor: through Carrel, so the
 * browser draws a same-origin image it may export. Only a raster the site lists, and no larger than
 * the site's own upload limit.
 */
export async function mediaBytes(
  source: ContentSource,
  id: string,
  fetcher: typeof fetch = timedFetch,
): Promise<{ bytes: ArrayBuffer; type: string } | null> {
  const { capabilities } = await source.client.meta();
  const limit = capabilities.mediaUpload?.maxBytes ?? 0;
  const detail = capabilities.media ? await source.client.media.get(id).catch(() => null) : null;
  if (!detail || !CROPPABLE.includes(bareType(detail.contentType)) || detail.bytes > limit)
    return null;
  const src = absoluteUrl(source.site.origin, detail.url);
  // The site's own files only: an absolute URL in its answer must not make Carrel fetch some other host.
  if (new URL(src).origin !== new URL(source.site.origin).origin) return null;
  const response = await fetcher(src);
  if (!response.ok) return null;
  // The declared size is checked before the body is read, so a site that lies about it costs a header, not the file.
  if (Number(response.headers.get("content-length") ?? 0) > limit) return null;
  const bytes = await readCapped(response, limit);
  return bytes === null ? null : { bytes, type: bareType(detail.contentType) };
}

/** A body read no further than `limit` bytes; null when it is longer, whatever its headers said. */
async function readCapped(response: Response, limit: number): Promise<ArrayBuffer | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out.buffer;
}

/** As siteUnreachable, and a site with no media library (501) says so. */
export function unreachable(error: unknown): string | null {
  if (error instanceof SiteApiError && error.status === 501)
    return "This site has no media library yet.";
  return siteUnreachable(error);
}

/** One posted intent, as the kit runs it. The same for this page's forms with no script and the media endpoint's. */
export async function runIntent(
  env: Env,
  viewer: Viewer,
  slug: string | undefined,
  form: FormData,
): Promise<IntentResult> {
  const project = await requireSiteProject(env.DB, viewer, slug, "read");
  return answer(() => runMediaIntent(mediaSource(env, project, viewer), form), unreachable);
}

export const DELETE_LIMIT = 25;

/**
 * Deletes library files for good for an AI session, through the same kit steps as the Desk's buttons: a file is moved to
 * the trash first where the site has one, then deleted with the count typed as the confirmation. The kit refuses a person
 * who is not the Owner and the site refuses a file a page still uses, so each file ends as deleted or refused, named.
 */
export async function deleteMediaFiles(
  env: Env,
  viewer: Viewer,
  slug: string,
  ids: string[],
  fetcher?: typeof fetch,
): Promise<IntentResult> {
  const source = await mediaSourceFor(env, viewer, slug, fetcher);
  return answer(async () => {
    const offers = (await source.client.meta()).capabilities;
    if (offers.mediaTrash) {
      for (const id of ids) {
        const detail = await source.client.media.get(id).catch(() => null);
        if (!detail || detail.trashedAt) continue;
        const trashed = await runMediaIntent(source, {
          intent: "trash",
          ids: [id],
          versions: [detail.version ?? ""],
        });
        if (!trashed.ok) return trashed;
      }
    }
    return runMediaIntent(source, { intent: "delete", ids, confirm: String(ids.length) });
  }, unreachable);
}

/**
 * Brings a picture into a site's library from its https address, for an AI session, through the Desk's own Import: the
 * site fetches and checks it, shrinks it as an upload would be, and a file already stored is reported, not stored twice.
 */
export async function importMediaFile(
  env: Env,
  viewer: Viewer,
  slug: string,
  input: { url: string; alt: string; filename?: string },
  fetcher?: typeof fetch,
): Promise<IntentResult> {
  const source = await mediaSourceFor(env, viewer, slug, fetcher);
  return answer(
    () =>
      runMediaIntent(source, {
        intent: "import",
        url: input.url,
        alt: input.alt,
        filename: input.filename ?? "",
      }),
    unreachable,
  );
}

export const MEDIA_PAGE = 25;

/** The lenses a list can open on (site-api's MEDIA_LENSES); the default is the files with no alt text. */
export const MEDIA_LENS_NAMES = [
  "no-alt",
  "unattached",
  "large",
  "duplicates",
  "license-expired",
  "oversized",
] as const;

/**
 * A page of a site's library for an AI session: by default the files with no alt text (and not marked decorative), each
 * with where it is used, its size and its address, so a session can look at the picture and write the alt. Read only.
 */
export async function listMediaFiles(
  env: Env,
  viewer: Viewer,
  slug: string,
  query: { lens?: string; q?: string; cursor?: string },
  fetcher?: typeof fetch,
): Promise<
  | {
      ok: true;
      lens: string;
      total: number | null;
      files: Record<string, unknown>[];
      next_cursor: string | null;
    }
  | { ok: false; message: string }
> {
  const source = await mediaSourceFor(env, viewer, slug, fetcher);
  const lens = query.lens ?? "no-alt";
  try {
    const list = await source.client.media.list({
      lens: lens as (typeof MEDIA_LENS_NAMES)[number],
      limit: MEDIA_PAGE,
      ...(query.q ? { q: query.q } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
    });
    const origin = source.site.origin.replace(/\/+$/, "");
    const files = await Promise.all(
      list.items.map(async (item) => {
        const detail = await source.client.media.get(item.id).catch(() => null);
        return {
          id: item.id,
          filename: item.filename,
          contentType: item.contentType,
          width: item.width,
          height: item.height,
          alt: item.alt,
          decorative: item.decorative === true,
          caption: item.caption ?? "",
          url: absoluteUrl(origin, item.url),
          version: item.version ?? detail?.version ?? null,
          usedBy: (detail?.usedBy ?? []).map((use) => ({
            type: use.type,
            id: use.id,
            title: use.title,
            detail: use.detail,
          })),
        };
      }),
    );
    return {
      ok: true,
      lens,
      total: list.total ?? null,
      files,
      next_cursor: list.nextCursor,
    };
  } catch (error) {
    const message = unreachable(error);
    if (message === null) throw error;
    return { ok: false, message };
  }
}

/**
 * What the site's own suggester (site-api's mediaSuggester, behind the media group's `suggestions`) writes as one file's
 * alt text. Nothing is written: the caller decides, through setMediaAlt.
 */
export async function suggestMediaAlt(
  env: Env,
  viewer: Viewer,
  slug: string,
  id: string,
  fetcher?: typeof fetch,
): Promise<
  | {
      ok: true;
      alt: string | null;
      model: string;
      usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    }
  | { ok: false; message: string }
> {
  const source = await mediaSourceFor(env, viewer, slug, fetcher);
  try {
    const made = await source.client.media.suggestions(id);
    return { ok: true, alt: made.alt, model: made.model, usage: made.usage };
  } catch (error) {
    const message = unreachable(error);
    if (message !== null) return { ok: false, message };
    if (error instanceof SiteApiError) return { ok: false, message: error.message };
    throw error;
  }
}

/**
 * Writes the alt text of one library file for an AI session, or marks it decorative, through the Desk's own alt step: the
 * site refuses an alt that is the file name, a bare word such as "image", an address, or too long, and refuses an alt sent
 * with decorative. The version is read first so a file changed in between is refused, not overwritten.
 */
export async function setMediaAlt(
  env: Env,
  viewer: Viewer,
  slug: string,
  input: { id: string; alt: string; decorative: boolean },
  fetcher?: typeof fetch,
): Promise<IntentResult> {
  const source = await mediaSourceFor(env, viewer, slug, fetcher);
  return answer(async () => {
    const detail = await source.client.media.get(input.id).catch(() => null);
    if (!detail) return { ok: false, message: `No file ${input.id} in this site's library.` };
    return runMediaIntent(source, {
      intent: "alt",
      ids: [input.id],
      versions: [detail.version ?? ""],
      alt: input.alt,
      ...(input.decorative ? { decorative: "yes" } : {}),
    });
  }, unreachable);
}
