// The per-minute job: sends every schedule whose time has come through writeToSite, as the person who scheduled it,
// with every check a publish from Desk gets (schedules.server.ts holds them).

import { and, asc, eq, isNull, lte } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { schedules } from "~/db/schedules";
import { people, projects } from "~/db/schema";
import { readDoc, writeToSite } from "~/lib/content.server";
import { currentRole, type Viewer } from "~/lib/people.server";
import type { SiteProject } from "~/lib/projects.server";
import { one, release } from "~/lib/schedules.server";
import { isSiteId } from "~/lib/sites.server";
import { logEvent } from "@dustinedwards/site-runtime/log";

/** At most this many go out in one run; the rest are due again a minute later. */
const DUE_LIMIT = 25;

/** The schedules whose time has come and that no refusal holds back, oldest first. */
function due(db: D1Database, now: Date) {
  return drizzle(db)
    .select()
    .from(schedules)
    .where(and(lte(schedules.publishAt, now.toISOString()), isNull(schedules.error)))
    .orderBy(asc(schedules.publishAt))
    .limit(DUE_LIMIT)
    .all();
}

async function refuse(db: D1Database, row: typeof schedules.$inferSelect, error: string) {
  await drizzle(db).update(schedules).set({ error }).where(one(row.projectId, row.itemId));
  logEvent(
    "schedule.refused",
    { projectId: row.projectId, itemId: row.itemId, kind: row.kind, error },
    { level: "error" },
  );
}

export type DueRun = { sent: number; dropped: number; refused: number; failed: number };

/**
 * Sends every due schedule. A post that is gone, in the trash or already where the schedule would put it drops its
 * schedule; a refusal (the person may no longer publish it, an image with no alt text, a conflict) is kept on the row
 * for the person and not tried again; a site that does not answer is tried again on the next run.
 */
export async function publishDue(
  env: Env,
  now = new Date(),
  fetcher?: typeof fetch,
): Promise<DueRun> {
  const run: DueRun = { sent: 0, dropped: 0, refused: 0, failed: 0 };
  const d = drizzle(env.DB);
  for (const row of await due(env.DB, now)) {
    try {
      const [project, person, role] = await Promise.all([
        d
          .select({
            id: projects.id,
            slug: projects.slug,
            name: projects.name,
            site: projects.site,
          })
          .from(projects)
          .where(eq(projects.id, row.projectId))
          .get(),
        d
          .select({
            id: people.id,
            email: people.email,
            name: people.name,
            isOwner: people.isOwner,
            isReviewer: people.isReviewer,
          })
          .from(people)
          .where(eq(people.id, row.personId))
          .get(),
        currentRole(env.DB, env, row.personId, row.projectId),
      ]);
      if (!project || !isSiteId(project.site)) {
        await release(env.DB, row.projectId, row.itemId);
        run.dropped++;
        continue;
      }
      if (!person || !role) {
        await refuse(
          env.DB,
          row,
          "The person who scheduled this no longer works on this site, so it was not sent.",
        );
        run.refused++;
        continue;
      }
      // The roster decides who is an Owner (as findViewer does), and currentRole already read it.
      const viewer: Viewer = { ...person, isOwner: role === "owner" };
      const site: SiteProject = { ...project, site: project.site, role };
      const current = await readDoc(env, site, row.itemId, fetcher);
      if (
        !current ||
        current.trashedAt ||
        (row.kind === "publish" && current.status === "published") ||
        (row.kind === "update" && current.status !== "published")
      ) {
        await release(env.DB, row.projectId, row.itemId);
        run.dropped++;
        continue;
      }
      const outcome = await writeToSite(
        env,
        site,
        viewer,
        row.itemId,
        {
          action: "publish",
          expectedVersion: current.version,
          ...(row.source !== null ? { source: row.source } : {}),
        },
        fetcher,
        { ...(row.client ? { client: row.client } : {}), keepDraft: true },
      );
      if (outcome.ok) run.sent++;
      else if (outcome.reason === "failed") run.failed++;
      else {
        await refuse(env.DB, row, outcome.message);
        run.refused++;
      }
    } catch (error) {
      // writeToSite's own refusal of a person who may not publish this post.
      if (error instanceof Response && error.status === 403) {
        await refuse(env.DB, row, "The person who scheduled this may no longer publish it.");
        run.refused++;
        continue;
      }
      // The post or its project is gone: a retry every minute can never work.
      if (error instanceof Response && error.status === 404) {
        await refuse(env.DB, row, "The post is no longer there.");
        run.refused++;
        continue;
      }
      run.failed++;
      logEvent(
        "schedule.failed",
        { projectId: row.projectId, itemId: row.itemId, error: String(error) },
        { level: "error" },
      );
    }
  }
  if (run.failed > 0)
    throw new Error(`${run.failed} scheduled post(s) were not sent; tried again next run`);
  return run;
}
