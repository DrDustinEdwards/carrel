// Mirrors drizzle/0051_schedules.sql, which owns the shape. Change both in the same commit.

import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { people, projects } from "./schema";

/** What Carrel holds to send at its time (drizzle/0051_schedules.sql): a draft's publish, or a live post's update. */
export const schedules = sqliteTable(
  "schedules",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    itemId: text("item_id").notNull(),
    kind: text("kind", { enum: ["publish", "update"] }).notNull(),
    publishAt: text("publish_at").notNull(),
    // An update's text; null for a publish, which sends the site's draft.
    source: text("source"),
    personId: integer("person_id")
      .notNull()
      .references(() => people.id),
    client: text("client"),
    scheduledAt: text("scheduled_at").notNull(),
    // Why the last attempt was refused; it then waits for the person.
    error: text("error"),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.itemId] }), index("schedules_due").on(t.publishAt)],
);
