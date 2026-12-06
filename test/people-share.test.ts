// Sharing one project from its page: the Share panel adds or updates a coauthor on this project only.

import { beforeEach, describe, expect, it } from "vitest";

import { shareFromForm } from "~/lib/people-admin.server";

import { addBook, addPerson, addProject, resetDb, share, testEnv } from "./env";
import { viewerFor } from "./site";

let projectId: number;
let bookId: number;
let wifeId: number;

beforeEach(async () => {
  await resetDb();
  await addPerson("owner@test.invalid", { owner: true });
  wifeId = await addPerson("wife@test.invalid");
  projectId = await addProject("de-info", "dustinedwards");
  bookId = await addBook("novel");
  await share(projectId, wifeId, "editor");
});

describe("the Share panel", () => {
  const form = (fields: Record<string, string>) =>
    Object.entries(fields).reduce((body, [k, v]) => (body.set(k, v), body), new FormData());
  const roles = (email: string) =>
    testEnv.DB.prepare(
      "SELECT m.project_id, m.role FROM project_members m JOIN people p ON p.id = m.person_id WHERE p.email = ? ORDER BY m.project_id",
    )
      .bind(email)
      .all();

  it("adds a new coauthor onto this project only, gives an existing person the role, and leaves no one behind on a refusal", async () => {
    const owner = await viewerFor("owner@test.invalid");
    expect(
      await shareFromForm(
        testEnv,
        owner,
        bookId,
        form({ email: " New@Test.Invalid ", name: "New", role: "reader" }),
      ),
    ).toMatchObject({
      ok: true,
      email: "new@test.invalid",
      added: true,
    });
    expect((await roles("new@test.invalid")).results).toEqual([
      { project_id: bookId, role: "reader" },
    ]);

    expect(
      await shareFromForm(
        testEnv,
        owner,
        bookId,
        form({ email: "wife@test.invalid", name: "Ignored", role: "editor" }),
      ),
    ).toMatchObject({ ok: true, added: false });
    expect((await roles("wife@test.invalid")).results).toEqual([
      { project_id: projectId, role: "editor" },
      { project_id: bookId, role: "editor" },
    ]);

    expect(
      await shareFromForm(
        testEnv,
        owner,
        bookId,
        form({ email: "late@test.invalid", name: "", role: "author" }),
      ),
    ).toMatchObject({ ok: false, message: expect.stringMatching(/book/) });
    expect(
      await testEnv.DB.prepare(
        "SELECT COUNT(*) AS n FROM people WHERE email = 'late@test.invalid'",
      ).first(),
    ).toEqual({ n: 0 });
  });
});
