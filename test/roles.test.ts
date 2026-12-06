// Planted problems for shared access: a person may do only what their role on a project allows,
// and sees nothing of a project not shared with them.

import { beforeEach, describe, expect, it } from "vitest";

import { findViewer, requireAction, visibleProjects, type Viewer } from "~/lib/people.server";
import { can, mayPublish } from "~/lib/roles";
import { addPerson, addProject, resetDb, share, testEnv } from "./env";

let owner: Viewer;
let reader: Viewer;
let editor: Viewer;
let outsider: Viewer;
let novel: number;
let series: number;

beforeEach(async () => {
  await resetDb();
  await addPerson("owner@test.invalid", { owner: true });
  const readerId = await addPerson("reader@test.invalid");
  const editorId = await addPerson("editor@test.invalid");
  await addPerson("outsider@test.invalid");
  novel = await addProject("paluxy-portal");
  series = await addProject("blog-series");
  await share(novel, readerId, "reader");
  await share(novel, editorId, "editor");
  owner = (await findViewer(testEnv.DB, testEnv, "owner@test.invalid"))!;
  reader = (await findViewer(testEnv.DB, testEnv, "reader@test.invalid"))!;
  editor = (await findViewer(testEnv.DB, testEnv, "editor@test.invalid"))!;
  outsider = (await findViewer(testEnv.DB, testEnv, "outsider@test.invalid"))!;
});

async function status(
  viewer: Viewer,
  project: number,
  action: Parameters<typeof requireAction>[3],
) {
  try {
    await requireAction(testEnv.DB, viewer, project, action);
    return 200;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown.status;
    throw thrown;
  }
}

describe("roles: refusals", () => {
  it("refuses an Editor who sends externally or manages people", async () => {
    expect(await status(editor, novel, "send_external")).toBe(403);
    expect(await status(editor, novel, "manage")).toBe(403);
  });

  it("answers 404 for a shared user on a project not shared with them", async () => {
    expect(await status(reader, series, "read")).toBe(404);
  });
});

describe("roles: what is allowed", () => {
  it("lets a Reader read and comment", async () => {
    expect(await status(reader, novel, "read")).toBe(200);
    expect(await status(reader, novel, "comment")).toBe(200);
  });

  it("lets the Owner do everything on every project, shared or not", async () => {
    for (const action of [
      "read",
      "comment",
      "edit",
      "publish",
      "send_external",
      "manage",
    ] as const) {
      expect(await status(owner, series, action)).toBe(200);
    }
  });
});

describe("roles: what each person sees", () => {
  it("shows a shared user only the projects shared with them", async () => {
    expect((await visibleProjects(testEnv.DB, reader)).map((p) => p.slug)).toEqual([
      "paluxy-portal",
    ]);
    expect(await visibleProjects(testEnv.DB, outsider)).toEqual([]);
  });

  it("makes the Owner the admin roster, and shows the Owner every project", async () => {
    const roster = { ADMIN_EMAIL: "Boss@Test.invalid", CO_OWNER_EMAILS: "co@test.invalid" };
    // A co-owner is the Owner with a row made on first sign-in, and an admin is never disabled.
    expect(await findViewer(testEnv.DB, roster, "CO@test.invalid")).toMatchObject({
      email: "co@test.invalid",
      isOwner: true,
    });
    await testEnv.DB.prepare(
      "UPDATE people SET disabled_at = '2026-09-27T00:00:00Z' WHERE email = 'co@test.invalid'",
    ).run();
    expect(await findViewer(testEnv.DB, roster, "co@test.invalid")).toMatchObject({
      isOwner: true,
    });
    // The table's one Owner flag moves to the main admin, and a row not on the roster is no Owner.
    expect((await findViewer(testEnv.DB, roster, "boss@test.invalid"))?.isOwner).toBe(true);
    const flagged = await testEnv.DB.prepare("SELECT email FROM people WHERE is_owner = 1").all<{
      email: string;
    }>();
    expect(flagged.results.map((r) => r.email)).toEqual(["boss@test.invalid"]);
    expect((await findViewer(testEnv.DB, roster, "owner@test.invalid"))?.isOwner).toBe(false);

    expect((await visibleProjects(testEnv.DB, owner)).map((p) => p.slug).sort()).toEqual([
      "blog-series",
      "paluxy-portal",
    ]);
  });
});

describe("schema: the Owner cannot be granted twice", () => {
  it("refuses 'owner' as a membership role", async () => {
    const id = await addPerson("sneaky@test.invalid");
    await expect(
      testEnv.DB.prepare(
        "INSERT INTO project_members (project_id, person_id, role) VALUES (?, ?, 'owner')",
      )
        .bind(novel, id)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/i);
  });
});

describe("who publishes", () => {
  it("lets only the Owner publish any post or send outside Carrel, and an Author only their own posts", () => {
    expect(mayPublish("owner", false)).toBe(true);
    expect(mayPublish("author", true)).toBe(true);
    expect(mayPublish("author", false)).toBe(false);
    for (const role of ["reader", "editor"] as const) expect(mayPublish(role, true)).toBe(false);
    expect(mayPublish(null, true)).toBe(false);
    for (const role of ["reader", "editor", "author"] as const)
      expect(can(role, "send_external")).toBe(false);
    expect(can("owner", "send_external")).toBe(true);
  });
});
