// The one view's index of a site's content: what the site reports, cached in D1 with FTS5 over title
// and body, refreshed on every save and by the 15-minute cron. The site stays the authority.

import type { ContentDoc, ContentSummary } from "@dustinedwards/site-api";
import type { PostQuery } from "@dustinedwards/site-api/admin";
import { SiteApiError } from "@dustinedwards/site-api/client";
import { and, asc, desc, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { siteItems } from "~/db/schema";
import { heldFor, heldIn, type Held } from "~/lib/schedules.server";
import { publicUrl, siteClient, type SiteId } from "~/lib/sites.server";

type PostStatus = NonNullable<PostQuery["status"]>;

/**
 * Workers Paid allows 10,000 subrequests per invocation by default, and a D1 call counts as one
 * (developers.cloudflare.com/workers/platform/limits/#subrequests; Workers Free
 * stays at 50). Carrel is on Workers Paid.
 */
export const SUBREQUEST_LIMIT = 10_000;

const PAGE_SIZE = 200;
const MAX_PAGES = 10;

/**
 * Bodies read per refresh. A refresh costs at most MAX_PAGES list calls, three D1 calls (the known
 * rows, the schedules Carrel holds and the summaries' batch), and two per body (its fetch and its batch): 13 + 2 x 200 = 413,
 * inside a tenth of SUBREQUEST_LIMIT, so the cron's other work in the same invocation (the health check,
 * other sites' refreshes) always has room. The rest are reported as pending and read on the next run.
 */
export const MAX_BODY_FETCHES = 200;

/** The most subrequests one refresh can make, from the counts above. */
export const REFRESH_MAX_SUBREQUESTS = MAX_PAGES + 3 + 2 * MAX_BODY_FETCHES;

export type IndexedItem = {
  itemId: string;
  kind: string;
  title: string;
  status: PostStatus;
  path: string | null;
  publishAt: string | null;
  /** When the update waiting on a live post goes live; null when none waits. */
  updateAt: string | null;
  publishedAt: string | null;
  updatedAt: string | null;
};

type ProjectRef = { id: number; site: SiteId };

/** The site's item with what Carrel holds for it: a draft with a publish held is scheduled. */
function summaryRow(
  projectId: number,
  item: ContentSummary,
  syncedAt: string,
  held: Held | null | undefined,
) {
  const publish = item.status === "draft" && held?.kind === "publish" ? held.publishAt : null;
  return {
    projectId,
    itemId: item.id,
    kind: item.kind,
    title: item.title,
    status: publish ? ("scheduled" as const) : item.status,
    path: item.path,
    publishAt: publish,
    updateAt: item.status === "published" && held?.kind === "update" ? held.publishAt : null,
    publishedAt: item.publishedAt,
    updatedAt: item.updatedAt,
    syncedAt,
  };
}

function writeBody(db: D1Database, projectId: number, itemId: string, title: string, body: string) {
  return [
    db
      .prepare("DELETE FROM site_items_fts WHERE project_id = ? AND item_id = ?")
      .bind(projectId, itemId),
    db
      .prepare("INSERT INTO site_items_fts (project_id, item_id, title, body) VALUES (?, ?, ?, ?)")
      .bind(projectId, itemId, title, body),
  ];
}

/** Indexes one item from a document already in hand, as after a save: no extra request to the site. */
export async function indexDoc(
  db: D1Database,
  projectId: number,
  doc: ContentDoc,
  now = new Date(),
): Promise<void> {
  const row = summaryRow(projectId, doc, now.toISOString(), await heldFor(db, projectId, doc.id));
  const d = drizzle(db);
  await d
    .insert(siteItems)
    .values({ ...row, bodyUpdatedAt: doc.updatedAt ?? "" })
    .onConflictDoUpdate({
      target: [siteItems.projectId, siteItems.itemId],
      set: { ...row, bodyUpdatedAt: doc.updatedAt ?? "" },
    });
  await db.batch(writeBody(db, projectId, doc.id, doc.title, doc.source));
}

/** Drops one item from the index after the site deleted it. The index is a cache; the site stays the authority. */
export async function removeFromIndex(
  db: D1Database,
  projectId: number,
  itemId: string,
): Promise<void> {
  await db.batch([
    db
      .prepare("DELETE FROM site_items WHERE project_id = ? AND item_id = ?")
      .bind(projectId, itemId),
    db
      .prepare("DELETE FROM site_items_fts WHERE project_id = ? AND item_id = ?")
      .bind(projectId, itemId),
  ]);
}

/** `limited`: the site's rate limit refused a body read, so the reads stopped there and the rest are pending. */
export type RefreshResult = {
  listed: number;
  fetched: number;
  removed: number;
  pending: number;
  limited: boolean;
};

/** The site's limiter refused the request (site-api's `rate-limited`, 429): its budget, not a fault. */
export function isRateLimited(error: unknown): boolean {
  return error instanceof SiteApiError && error.status === 429;
}

export const faultLevel = (error: unknown) => (isRateLimited(error) ? "warn" : "error");

/**
 * Lists every item, upserts the summaries, drops items the site no longer lists, and fetches the
 * body of up to MAX_BODY_FETCHES items whose updatedAt moved since their body was read. The rest are
 * reported as pending and caught up on the next run. A body read the site's rate limit refuses ends the
 * reads for this run: every body read so far is kept, the rest stay pending, and the next run (a quarter
 * hour later, longer than the site's one-minute window) carries on.
 */
export async function refreshIndex(
  env: Env,
  project: ProjectRef,
  fetcher?: typeof fetch,
  now = new Date(),
): Promise<RefreshResult> {
  const client = siteClient(env, project.site, fetcher);
  const items: ContentSummary[] = [];
  let cursor: string | undefined;
  let complete = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await client.list({ limit: PAGE_SIZE, cursor });
    items.push(...result.items);
    if (!result.nextCursor) {
      complete = true;
      break;
    }
    cursor = result.nextCursor;
  }

  const d = drizzle(env.DB);
  const syncedAt = now.toISOString();
  const known = new Map(
    (
      await d
        .select({ itemId: siteItems.itemId, bodyUpdatedAt: siteItems.bodyUpdatedAt })
        .from(siteItems)
        .where(eq(siteItems.projectId, project.id))
        .all()
    ).map((r) => [r.itemId, r.bodyUpdatedAt]),
  );

  const listed = new Set(items.map((i) => i.id));
  const held = await heldIn(env.DB, project.id);
  const statements: D1PreparedStatement[] = [];
  for (const item of items) {
    const row = summaryRow(project.id, item, syncedAt, held.get(item.id));
    statements.push(
      env.DB.prepare(
        `INSERT INTO site_items (project_id, item_id, kind, title, status, path, publish_at, update_at, published_at, updated_at, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, item_id) DO UPDATE SET kind = excluded.kind, title = excluded.title,
           status = excluded.status, path = excluded.path, publish_at = excluded.publish_at, update_at = excluded.update_at,
           published_at = excluded.published_at, updated_at = excluded.updated_at, synced_at = excluded.synced_at`,
      ).bind(
        row.projectId,
        row.itemId,
        row.kind,
        row.title,
        row.status,
        row.path,
        row.publishAt,
        row.updateAt,
        row.publishedAt,
        row.updatedAt,
        row.syncedAt,
      ),
    );
  }
  // An incomplete walk lists only the first pages: dropping what it did not reach would delete real items.
  const gone = complete ? [...known.keys()].filter((id) => !listed.has(id)) : [];
  for (const itemId of gone) {
    statements.push(
      env.DB.prepare("DELETE FROM site_items WHERE project_id = ? AND item_id = ?").bind(
        project.id,
        itemId,
      ),
      env.DB.prepare("DELETE FROM site_items_fts WHERE project_id = ? AND item_id = ?").bind(
        project.id,
        itemId,
      ),
    );
  }
  if (statements.length > 0) await env.DB.batch(statements);

  // body_updated_at is null until a body is read, and "" once read from an item with no updatedAt,
  // so a site that omits updatedAt is read once rather than on every run.
  const stale = items.filter((i) => {
    const readAt = known.get(i.id);
    return readAt === undefined || readAt === null || readAt !== (i.updatedAt ?? "");
  });
  const due = stale.slice(0, MAX_BODY_FETCHES);
  let fetched = 0;
  let limited = false;
  for (const item of due) {
    let doc: ContentDoc;
    try {
      doc = await client.get(item.id);
    } catch (error) {
      // Listed, then deleted before its body was read (a post removed mid-run): the next listing drops it.
      if (error instanceof SiteApiError && error.status === 404) continue;
      if (!isRateLimited(error)) throw error;
      limited = true;
      break;
    }
    await env.DB.batch([
      ...writeBody(env.DB, project.id, doc.id, doc.title, doc.source),
      env.DB.prepare(
        "UPDATE site_items SET body_updated_at = ? WHERE project_id = ? AND item_id = ?",
      ).bind(doc.updatedAt ?? "", project.id, doc.id),
      // A publication announced while the site could not be read back has no address yet.
      ...(doc.status === "published" && doc.path
        ? [
            env.DB.prepare(
              "UPDATE social_events SET url = ?, title = ? WHERE project_id = ? AND item_id = ? AND url = '' AND published_at IS NOT NULL",
            ).bind(publicUrl(env, project.site, doc.path), doc.title, project.id, doc.id),
          ]
        : []),
    ]);
    fetched++;
  }

  return {
    listed: items.length,
    fetched,
    removed: gone.length,
    pending: stale.length - fetched,
    limited,
  };
}

/**
 * The search as an FTS5 expression: each word quoted (so punctuation is text, never syntax), all
 * required, the last one a prefix so results follow typing.
 */
export function ftsQuery(q: string): string | null {
  const words = q.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return null;
  return words
    .slice(0, 8)
    .map((w, i, all) => `"${w.replaceAll('"', '""')}"${i === all.length - 1 ? "*" : ""}`)
    .join(" ");
}

type Filters = { q?: string; status?: PostStatus; kind?: string };

/**
 * The kinds Carrel presents as writing, read from the site's own metadata rather than named here:
 * site-api reports a kind only as a free string. A kind is writing when any of its items has a page
 * on the site (a path) or is not yet published. A data kind (the dustinedwards lab registry:
 * equipment, reagent, primer, strain) is published with no page at all, so it stays in the index but
 * out of every writing list and its count, whatever it is called. A site-api field that says
 * "writing" would replace this rule.
 */
function writingKinds(projectId: number): SQL {
  return sql`${siteItems.kind} IN (SELECT kind FROM site_items WHERE project_id = ${projectId} AND (path IS NOT NULL OR status != 'published'))`;
}

export async function searchItems(
  db: D1Database,
  projectId: number,
  filters: Filters,
): Promise<IndexedItem[]> {
  return (await searchItemsPage(db, projectId, filters, { offset: 0, limit: 500 })).items;
}

/**
 * One page of searchItems, in the same order: `limit` items from `offset`, and whether more follow.
 * One row past the page is read to answer that, never a count.
 */
export async function searchItemsPage(
  db: D1Database,
  projectId: number,
  filters: Filters,
  page: { offset: number; limit: number },
): Promise<{ items: IndexedItem[]; hasMore: boolean }> {
  const conditions: SQL[] = [eq(siteItems.projectId, projectId), writingKinds(projectId)];
  if (filters.status) conditions.push(eq(siteItems.status, filters.status));
  if (filters.kind) conditions.push(eq(siteItems.kind, filters.kind));
  const match = filters.q ? ftsQuery(filters.q) : null;
  if (filters.q && !match) return { items: [], hasMore: false };
  if (match) {
    conditions.push(
      sql`${siteItems.itemId} IN (SELECT item_id FROM site_items_fts WHERE site_items_fts MATCH ${match} AND project_id = ${projectId})`,
    );
  }
  const rows = await drizzle(db)
    .select({
      itemId: siteItems.itemId,
      kind: siteItems.kind,
      title: siteItems.title,
      status: siteItems.status,
      path: siteItems.path,
      publishAt: siteItems.publishAt,
      updateAt: siteItems.updateAt,
      publishedAt: siteItems.publishedAt,
      updatedAt: siteItems.updatedAt,
    })
    .from(siteItems)
    .where(and(...conditions))
    .orderBy(desc(siteItems.updatedAt), asc(siteItems.itemId))
    .limit(page.limit + 1)
    .offset(page.offset)
    .all();
  return { items: rows.slice(0, page.limit), hasMore: rows.length > page.limit };
}

/**
 * One item's kind and address for the checks, with no scan of the project's items: its own row, and for a draft with no
 * path of its own, the published siblings of its kind that show the address pattern (see sitePaths). null when the
 * index does not hold it as writing.
 */
export async function itemPlace(
  db: D1Database,
  projectId: number,
  itemId: string,
): Promise<{ kind: string; path: string | null } | null> {
  const d = drizzle(db);
  const own = await d
    .select({ kind: siteItems.kind, path: siteItems.path })
    .from(siteItems)
    .where(
      and(
        eq(siteItems.projectId, projectId),
        eq(siteItems.itemId, itemId),
        writingKinds(projectId),
      ),
    )
    .get();
  if (!own) return null;
  if (own.path) return own;
  const siblings = await d
    .select({ itemId: siteItems.itemId, kind: siteItems.kind, path: siteItems.path })
    .from(siteItems)
    .where(
      and(
        eq(siteItems.projectId, projectId),
        eq(siteItems.kind, own.kind),
        isNotNull(siteItems.path),
      ),
    )
    .orderBy(desc(siteItems.updatedAt))
    .limit(50)
    .all();
  return { kind: own.kind, path: sitePaths([{ itemId, ...own }, ...siblings]).get(itemId) ?? null };
}

export async function kindsIn(db: D1Database, projectId: number): Promise<string[]> {
  const rows = await drizzle(db)
    .selectDistinct({ kind: siteItems.kind })
    .from(siteItems)
    .where(and(eq(siteItems.projectId, projectId), writingKinds(projectId)))
    .orderBy(asc(siteItems.kind))
    .all();
  return rows.map((r) => r.kind);
}

/**
 * Where each item lives on the site, for links written in the editor: its own path when the site
 * gives one, otherwise the path its published siblings of the same kind follow (a draft post takes
 * the address the site's published posts have, with its own id). An item whose kind shows no such
 * pattern has no known address yet, and is left out of the link targets.
 */
export function sitePaths(
  items: readonly Pick<IndexedItem, "itemId" | "kind" | "path">[],
): Map<string, string> {
  const prefixes = new Map<string, string>();
  for (const i of items) {
    if (i.path && !prefixes.has(i.kind) && i.path.endsWith(`/${i.itemId}`))
      prefixes.set(i.kind, i.path.slice(0, -i.itemId.length));
  }
  const paths = new Map<string, string>();
  for (const i of items) {
    const prefix = prefixes.get(i.kind);
    const path = i.path ?? (prefix ? `${prefix}${i.itemId}` : null);
    if (path) paths.set(i.itemId, path);
  }
  return paths;
}
