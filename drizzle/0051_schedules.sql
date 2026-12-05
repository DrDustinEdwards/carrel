-- Carrel holds every scheduled publish and update and sends it to the site when its time comes, so no site stores a
-- post the public may not see yet (Dustin, 2026-12-05). One per item. publish: the site's draft goes live at
-- publish_at, and source is null. update: source replaces the live post then. error: why the last attempt was refused;
-- a refused one waits for the person and is not tried again. Every time is UTC ISO text, so the due scan compares text.
CREATE TABLE schedules (
  project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('publish', 'update')),
  publish_at TEXT NOT NULL,
  source TEXT,
  person_id INTEGER NOT NULL REFERENCES people (id),
  client TEXT,
  scheduled_at TEXT NOT NULL,
  error TEXT,
  PRIMARY KEY (project_id, item_id)
);
CREATE INDEX schedules_due ON schedules (publish_at);
