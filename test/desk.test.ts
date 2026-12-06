// Desk's Home, Writing list and header search read across every project the viewer may open, and only
// those: an AI draft is private to its person, a project not shared never appears, and a row set for
// later leaves the queue until it changes.

import { SiteApiError } from "@dustinedwards/site-api/client";
import { beforeEach, describe, expect, it } from "vitest";

import { bringBack, needsYou, searchEverything, setLater, writingRows } from "~/lib/desk.server";
import { continueWriting } from "~/lib/desk-writing.server";
import { unreachable } from "~/lib/mentions.server";
import { visibleProjects } from "~/lib/people.server";

import { addBook, addPerson, addProject, resetDb, share, testEnv } from "./env";
import { viewerFor } from "./site";

let mine: number;
let theirs: number;

beforeEach(async () => {
  await resetDb();
  await addPerson("owner@test.invalid", { owner: true });
  const editor = await addPerson("editor@test.invalid");
  mine = await addProject("de-info", "dustinedwards");
  theirs = await addProject("germs", "germomics");
  await share(mine, editor, "editor");
  const past = new Date(Date.now() - 3_600_000).toISOString();
  const rows: [number, string, string, string, string | null][] = [
    [mine, "alerts-wait", "Why the monitor waits", "published", null],
    [mine, "due-now", "Due now", "scheduled", past],
    [theirs, "rabies", "Rabies", "draft", null],
    [mine, "heat-block", "heat-block", "published", "no-path"],
  ];
  await testEnv.DB.batch(
    rows.map(([project, id, title, status, at]) =>
      testEnv.DB.prepare(
        "INSERT INTO site_items (project_id, item_id, kind, title, status, path, publish_at, synced_at) VALUES (?, ?, 'post', ?, ?, ?, ?, '2026-11-01T00:00:00Z')",
      ).bind(
        project,
        id,
        title,
        status,
        status === "published" && at === "no-path" ? null : `/blog/${id}`,
        status === "scheduled" ? at : null,
      ),
    ),
  );
  const person = await viewerFor("editor@test.invalid");
  await testEnv.DB.prepare(
    "INSERT INTO item_drafts (project_id, item_id, person_id, client, kind, body) VALUES (?, 'alerts-wait', ?, 'Claude', 'text', 'x')",
  )
    .bind(mine, person.id)
    .run();
});

describe("what Desk lists across projects", () => {
  it("shows each person only their own queue, and the Owner every project", async () => {
    const editor = await viewerFor("editor@test.invalid");
    const owner = await viewerFor("owner@test.invalid");
    const forEditor = await needsYou(testEnv.DB, editor, await visibleProjects(testEnv.DB, editor));
    expect(forEditor.map((n) => n.group).sort()).toEqual(["ai", "due"]);
    expect(forEditor.find((n) => n.group === "due")).toMatchObject({ urgency: "blocking" });
    // The AI draft belongs to the editor: the Owner is not asked to review it.
    const forOwner = await needsYou(testEnv.DB, owner, await visibleProjects(testEnv.DB, owner));
    expect(forOwner.map((n) => n.group)).toEqual(["due"]);
  });

  it("sends a book's waiting AI drafts to the book, not to a Writing list that holds sites only", async () => {
    const editor = await viewerFor("editor@test.invalid");
    const book = await addBook("novel");
    await share(book, editor.id, "editor");
    await testEnv.DB.prepare(
      "INSERT INTO item_drafts (project_id, item_id, person_id, client, kind, body) VALUES (?, 'chapters/01.md', ?, 'Claude', 'text', 'x')",
    )
      .bind(book, editor.id)
      .run();
    const needs = await needsYou(testEnv.DB, editor, await visibleProjects(testEnv.DB, editor));
    const hrefs = needs.filter((n) => n.group === "ai").map((n) => n.action.href);
    expect(hrefs).toContain("/b/novel");
    expect(hrefs).toContain("/writing?waiting=ai&site=de-info");
  });

  it("lists posts only from shared sites, leaves data kinds out, and finds by title", async () => {
    const editor = await viewerFor("editor@test.invalid");
    const owner = await viewerFor("owner@test.invalid");
    const seen = await writingRows(testEnv.DB, await visibleProjects(testEnv.DB, editor), {});
    expect(seen.rows.map((r) => r.itemId).sort()).toEqual(["alerts-wait", "due-now"]);
    expect(seen.counts).toMatchObject({ all: 2, published: 1, scheduled: 1 });
    const all = await writingRows(testEnv.DB, await visibleProjects(testEnv.DB, owner), {});
    expect(all.rows.map((r) => r.itemId)).toContain("rabies");
    expect(all.rows.map((r) => r.itemId)).not.toContain("heat-block");
    const found = await searchEverything(
      testEnv.DB,
      await visibleProjects(testEnv.DB, owner),
      "rabies",
    );
    expect(found).toMatchObject([{ label: "Rabies", group: "Posts", hint: "germs" }]);
  });

  it("keeps a row set for later off the queue until it changes or is brought back", async () => {
    const editor = await viewerFor("editor@test.invalid");
    const visible = await visibleProjects(testEnv.DB, editor);
    const ai = (await needsYou(testEnv.DB, editor, visible)).find((n) => n.group === "ai")!;
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    await setLater(testEnv.DB, editor, ai, tomorrow);
    expect((await needsYou(testEnv.DB, editor, visible)).filter((n) => !n.later)).toHaveLength(1);
    // A second draft changes the row ("2 AI drafts"), so it is back before tomorrow.
    await testEnv.DB.prepare(
      "INSERT INTO item_drafts (project_id, item_id, person_id, client, kind, body) VALUES (?, 'due-now', ?, 'Claude', 'text', 'x')",
    )
      .bind(mine, editor.id)
      .run();
    expect((await needsYou(testEnv.DB, editor, visible)).filter((n) => !n.later)).toHaveLength(2);
    const two = (await needsYou(testEnv.DB, editor, visible)).find((n) => n.group === "ai")!;
    await setLater(testEnv.DB, editor, two, tomorrow);
    await bringBack(testEnv.DB, editor, two.id);
    expect((await needsYou(testEnv.DB, editor, visible)).every((n) => !n.later)).toBe(true);
  });
});

describe("Continue writing and the Writing counts on a large index", () => {
  it("skips rooms of projects the person cannot open, and reads the title from the frontmatter alone", async () => {
    const editor = await viewerFor("editor@test.invalid");
    const insert = (project: number, item: string, source: string, at: string) =>
      testEnv.DB.prepare(
        "INSERT INTO rooms (project_id, item_id, source, saved_source, updated_at) VALUES (?, ?, ?, 'old', ?)",
      )
        .bind(project, item, source, at)
        .run();
    for (let i = 0; i < 25; i++)
      await insert(theirs, `other-${i}`, "x", `2026-12-01T00:00:${String(i).padStart(2, "0")}Z`);
    await insert(
      mine,
      "mine-1",
      "---\ntitle: Real title\n---\ntitle: not this one\n",
      "2026-11-01T00:00:00Z",
    );
    const visible = await visibleProjects(testEnv.DB, editor);
    const found = await continueWriting(testEnv.DB, editor, visible);
    expect(found.map((f) => f.title)).toEqual(["Real title"]);
  });

  it("counts every row, not only the first 2000", async () => {
    await testEnv.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100)
       INSERT INTO site_items (project_id, item_id, kind, title, status, path, synced_at)
       SELECT ?, 'bulk-' || i, 'post', 'Bulk ' || i, 'published', '/blog/bulk-' || i, '2026-11-01T00:00:00Z' FROM n`,
    )
      .bind(mine)
      .run();
    const owner = await viewerFor("owner@test.invalid");
    const visible = await visibleProjects(testEnv.DB, owner);
    const { counts, rows } = await writingRows(testEnv.DB, visible, { status: "published" }, 5);
    expect(counts.published).toBeGreaterThan(2100);
    expect(rows).toHaveLength(5);
  });
});

describe("a site's refusal on the mentions list", () => {
  it("says what the site refused instead of calling it an outage", () => {
    const refused = new SiteApiError(403, {
      error: "forbidden",
      message: "This key may not read mentions.",
    } as never);
    expect(unreachable(refused)).toBe("The site refused: This key may not read mentions.");
    expect(unreachable(new SiteApiError(502, null))).toBe("The site answered 502.");
    expect(unreachable(new Error("other"))).toBeNull();
  });
});
