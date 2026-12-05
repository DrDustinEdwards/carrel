// What Carrel holds to send at its time (Dustin, 2026-12-05): a draft's publish, or the text that replaces a live post.
// No site stores a post the public may not see yet, so no site hides one on its public reads. publish-due.server.ts
// sends each when its time comes.

import type { HeldSchedule, ScheduleStore } from "@dustinedwards/site-api/admin";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { schedules } from "~/db/schedules";

export type Held = HeldSchedule & {
  source: string | null;
  personId: number;
  client: string | null;
  error: string | null;
};

const at = (row: typeof schedules.$inferSelect): Held => ({
  id: row.itemId,
  kind: row.kind,
  publishAt: row.publishAt,
  scheduledAt: row.scheduledAt,
  source: row.source,
  personId: row.personId,
  client: row.client,
  error: row.error,
});

export const one = (projectId: number, itemId: string) =>
  and(eq(schedules.projectId, projectId), eq(schedules.itemId, itemId));

/** The schedule held for one post, or null. */
export async function heldFor(
  db: D1Database,
  projectId: number,
  itemId: string,
): Promise<Held | null> {
  const row = await drizzle(db).select().from(schedules).where(one(projectId, itemId)).get();
  return row ? at(row) : null;
}

/** Every schedule held for one project's site, by post id. */
export async function heldIn(db: D1Database, projectId: number): Promise<Map<string, Held>> {
  const rows = await drizzle(db)
    .select()
    .from(schedules)
    .where(eq(schedules.projectId, projectId))
    .all();
  return new Map(rows.map((row) => [row.itemId, at(row)]));
}

/** Holds a post's publish or update, replacing whatever was held for it (a reschedule). */
export async function hold(
  db: D1Database,
  projectId: number,
  itemId: string,
  input: {
    kind: "publish" | "update";
    publishAt: string;
    source: string | null;
    personId: number;
    client: string | null;
  },
  now = new Date(),
): Promise<void> {
  const values = {
    ...input,
    publishAt: new Date(input.publishAt).toISOString(),
    scheduledAt: now.toISOString(),
    error: null,
  };
  await drizzle(db)
    .insert(schedules)
    .values({ projectId, itemId, ...values })
    .onConflictDoUpdate({ target: [schedules.projectId, schedules.itemId], set: values });
}

/** Drops a post's schedule, and answers what was held (null when nothing was). */
export async function release(
  db: D1Database,
  projectId: number,
  itemId: string,
): Promise<Held | null> {
  const row = await drizzle(db).delete(schedules).where(one(projectId, itemId)).returning().get();
  return row ? at(row) : null;
}

/** A renamed post keeps its schedule under its new id. */
export async function moveHeld(
  db: D1Database,
  projectId: number,
  from: string,
  to: string,
): Promise<void> {
  await drizzle(db).update(schedules).set({ itemId: to }).where(one(projectId, from));
}

/** The posts list's view of what Carrel holds for one site (site-api's ScheduleStore). */
export function scheduleStore(db: D1Database, projectId: number): ScheduleStore {
  return {
    list: async () => [...(await heldIn(db, projectId)).values()],
    get: (id) => heldFor(db, projectId, id),
    async move(id, publishAt) {
      const row = await drizzle(db)
        .update(schedules)
        .set({ publishAt: new Date(publishAt).toISOString(), error: null })
        .where(one(projectId, id))
        .returning()
        .get();
      return row ? at(row) : null;
    },
    cancel: (id) => release(db, projectId, id),
  };
}
