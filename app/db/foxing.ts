// What Carrel keeps about a book released on Foxing (app/lib/foxing-release.server.ts).

import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { projects } from "./schema";

/** The Foxing book a book's chapters are sent to: the last part of its /write/<id> address. */
export const foxingBooks = sqliteTable("foxing_books", {
  projectId: integer("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  release: text("release").notNull(),
});

/** A chapter sent to a Foxing book: Foxing's id for it, and the change id of a send that has not answered yet. */
export const foxingChapters = sqliteTable(
  "foxing_chapters",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    release: text("release").notNull(),
    chapter: text("chapter").notNull(),
    foxingId: text("foxing_id"),
    version: integer("version"),
    status: text("status", { enum: ["draft", "ready"] }),
    sentHash: text("sent_hash"),
    sentAt: text("sent_at"),
    pendingChange: text("pending_change"),
    pendingHash: text("pending_hash"),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.release, t.chapter] })],
);
