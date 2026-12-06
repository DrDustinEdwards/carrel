// Work waiting on a person that the site does not know yet: an AI draft for a new slug is listed in
// the project's Posts, opens in the editor and previews as the AI draft; a post on the site carries a
// count of AI drafts waiting. All of it private to the person the drafts belong to.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { saveAiDraft } from "~/lib/ai.server";
import { autosave } from "~/lib/content.server";
import { refreshIndex } from "~/lib/index.server";
import { continueWriting } from "~/lib/desk-writing.server";
import { requireSiteProject } from "~/lib/projects.server";
import { titleOf } from "~/lib/waiting.server";
import { loader as editorLoader } from "~/routes/editor";
import { loader as previewLoader } from "~/routes/preview";
import { loader as projectLoader } from "~/routes/project";

import { seedDesk } from "./env";
import { connectedEnv, fakeSite, viewerFor, routeContext } from "./site";

const SLUG = "de-info";
let site: ReturnType<typeof fakeSite>;
let env: Env;
let projectId: number;

beforeEach(async () => {
  projectId = await seedDesk(SLUG);
  site = fakeSite();
  vi.stubGlobal("fetch", site.fetch);
  env = connectedEnv();
});

const context = (email: string) => routeContext(env, email);

async function aiDraft(email: string, item: string, source: string) {
  const viewer = await viewerFor(email);
  const project = await requireSiteProject(env.DB, viewer, SLUG, "edit");
  await saveAiDraft(env, project, { viewer, client: "Claude" }, item, { source });
}

/** What the posts page lists that the site does not have yet. */
async function list(email: string, query = "") {
  const request = new Request(`https://carrel.test/p/${SLUG}${query}`);
  return (
    await projectLoader({
      request,
      params: { project: SLUG },
      context: await context(email),
    } as never)
  ).fresh;
}

const NEW_POST = "---\ntitle: A desk apart\n---\nWords for a new post.\n";

describe("unsaved text in a live room", () => {
  it("is listed in Posts and in Continue writing", async () => {
    await env.DB.prepare(
      "INSERT INTO rooms (project_id, item_id, source, saved_source, updated_at) VALUES (?, 'in-a-room', ?, 'old', '2026-01-01')",
    )
      .bind(projectId, NEW_POST)
      .run();
    expect(await list("owner@test.invalid")).toMatchObject([
      { itemId: "in-a-room", title: "A desk apart", ownDraft: true },
    ]);
    const viewer = await viewerFor("owner@test.invalid");
    const visible = [{ id: projectId, kind: "site", name: "Site", slug: SLUG }] as never;
    expect(await continueWriting(env.DB, viewer, visible)).toMatchObject([
      { title: "A desk apart", href: expect.stringContaining("in-a-room") },
    ]);
  });
});

describe("the project's Posts list", () => {
  it("lists an AI draft for a post the site does not have, and its editor opens", async () => {
    await aiDraft("owner@test.invalid", "a-desk-apart", NEW_POST);
    const items = await list("owner@test.invalid");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ itemId: "a-desk-apart", title: "A desk apart", aiDrafts: 1 });

    const page = await editorLoader({
      params: { project: SLUG, item: "a-desk-apart" },
      context: await context("owner@test.invalid"),
    } as never);
    expect(page.source).toBe("");
    expect(page.aiDrafts).toHaveLength(1);
  });

  it("includes it under the Draft filter and the search, and leaves it out of Published and a kind", async () => {
    await aiDraft("owner@test.invalid", "a-desk-apart", NEW_POST);
    expect(await list("owner@test.invalid", "?status=draft")).toHaveLength(1);
    expect(await list("owner@test.invalid", "?q=desk")).toHaveLength(1);
    expect(await list("owner@test.invalid", "?q=elephant")).toHaveLength(0);
    expect(await list("owner@test.invalid", "?status=published")).toHaveLength(0);
    expect(await list("owner@test.invalid", "?kind=post")).toHaveLength(0);
  });

  it("lists a draft of the person's own for a new post too", async () => {
    const owner = await viewerFor("owner@test.invalid");
    const project = await requireSiteProject(env.DB, owner, SLUG, "edit");
    await autosave(env.DB, project, owner, "mine", {
      source: "---\ntitle: Mine\n---\nx\n",
      baseVersion: null,
    });
    const items = await list("owner@test.invalid");
    expect(items[0]).toMatchObject({ itemId: "mine", title: "Mine", ownDraft: true, aiDrafts: 0 });
  });

  it("marks a post on the site that has AI drafts waiting, with the count", async () => {
    await site.adapter.content.saveDraft("post-one", {
      source: "---\ntitle: Post one\n---\nOn the site.\n",
      expectedVersion: null,
      changeId: "s",
    });
    await refreshIndex(env, { id: projectId, site: "dustinedwards" });
    await aiDraft("owner@test.invalid", "post-one", "A better take.");
    await aiDraft("owner@test.invalid", "post-one", "Another take.");
    expect(await list("owner@test.invalid")).toHaveLength(0);
    const request = new Request(`https://carrel.test/p/${SLUG}`);
    const { data } = await projectLoader({
      request,
      params: { project: SLUG },
      context: await context("owner@test.invalid"),
    } as never);
    expect(data?.rows.find((r) => r.id === "post-one")?.notes).toEqual([
      { text: "2 AI drafts waiting", tone: "info" },
    ]);
  });

  it("PLANT: shows nobody else's AI drafts, and the editor of one still answers 404", async () => {
    await aiDraft("editor@test.invalid", "a-desk-apart", NEW_POST);
    expect(await list("owner@test.invalid")).toHaveLength(0);
    await expect(
      editorLoader({
        params: { project: SLUG, item: "a-desk-apart" },
        context: await context("owner@test.invalid"),
      } as never),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("the preview of an AI-draft-only post", () => {
  it("renders the AI draft through the site, labeled as an AI draft", async () => {
    await aiDraft("owner@test.invalid", "a-desk-apart", NEW_POST);
    const request = new Request(`https://carrel.test/p/${SLUG}/e/a-desk-apart/preview`);
    const response = (await previewLoader({
      request,
      params: { project: SLUG, item: "a-desk-apart" },
      context: await context("owner@test.invalid"),
    } as never)) as Response;
    const html = await response.text();
    expect(html).toContain("A desk apart");
    expect(html).toContain("AI draft from Claude. It is not your draft and it is not on the site.");
  });
});

describe("titleOf", () => {
  it("reads a plain or quoted frontmatter title, and nothing when there is none", () => {
    expect(titleOf("---\ntitle: Plain\n---\nx")).toBe("Plain");
    expect(titleOf('---\ntitle: "Quoted: yes"\n---\nx')).toBe("Quoted: yes");
    expect(titleOf("No frontmatter\ntitle: nope")).toBe("");
  });
});
