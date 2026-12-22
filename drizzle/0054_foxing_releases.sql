-- A book's release on Foxing: the id of the Foxing book its chapters are sent to (the last part of its /write/<id> address).
CREATE TABLE foxing_books (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  release TEXT NOT NULL
);

-- Each chapter sent to a Foxing book: Foxing's id for it, so a later send changes that chapter, and the change id of a send that has not
-- answered yet, so sending the same text again cannot add the chapter twice.
CREATE TABLE foxing_chapters (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  release TEXT NOT NULL,
  chapter TEXT NOT NULL,
  foxing_id TEXT,
  version INTEGER,
  status TEXT,
  sent_hash TEXT,
  sent_at TEXT,
  pending_change TEXT,
  pending_hash TEXT,
  PRIMARY KEY (project_id, release, chapter)
);
