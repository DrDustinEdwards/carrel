// Planted problems for writes to a site (design section 7, "Access, roles, key"): a Reader saves, an
// Editor publishes, an Editor changes a live post, a non-member reads, and a stale expectedVersion.
// Each must be refused, and refused before the site is asked to change anything.

import { requireSiteProject } from "~/lib/projects.server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { autosave, readDraft, writeToSite } from "~/lib/content.server";
import { refreshIndex } from "~/lib/index.server";

import { addProject, testEnv, seedDesk } from "./env";
import { connectedEnv, fakeSite, viewerFor, refusal, siteAs, SITE_ORIGIN } from "./site";

const SLUG = "de-info";

let projectId: number;

beforeEach(async () => {
  projectId = await seedDesk(SLUG, ["reader", "stranger"]);
});

const as = (email: string, action: "read" | "edit" | "publish" = "read") =>
  siteAs(SLUG, email, action);

/** A post already on the site, saved by the Owner, returned with its current version. */
async function seed(
  site: ReturnType<typeof fakeSite>,
  env: Env,
  status: "draft" | "published" = "draft",
) {
  const { viewer, project } = await as("owner@test.invalid");
  const saved = await writeToSite(
    env,
    project,
    viewer,
    "post-one",
    { action: "save", source: "# One\n", expectedVersion: null },
    site.fetch,
  );
  if (!saved.ok) throw new Error(saved.message);
  if (status === "draft") return saved.version;
  const published = await writeToSite(
    env,
    project,
    viewer,
    "post-one",
    { action: "publish", expectedVersion: saved.version },
    site.fetch,
  );
  if (!published.ok) throw new Error(published.message);
  return published.version;
}

function writesTo(site: ReturnType<typeof fakeSite>) {
  return site.requests.filter((r) => !r.startsWith("GET"));
}

describe("PLANT: a non-member reads", () => {
  it("is answered 404, the same as a project that does not exist", async () => {
    const stranger = await viewerFor("stranger@test.invalid");
    expect(await refusal(requireSiteProject(testEnv.DB, stranger, SLUG, "read"))).toBe(404);
    expect(await refusal(requireSiteProject(testEnv.DB, stranger, "no-such-project", "read"))).toBe(
      404,
    );
  });

  it("is answered 404 for a project that is not a site", async () => {
    await addProject("a-book");
    const owner = await viewerFor("owner@test.invalid");
    expect(await refusal(requireSiteProject(testEnv.DB, owner, "a-book", "read"))).toBe(404);
  });
});

describe("PLANT: a Reader saves", () => {
  it("is refused for autosave and for a save to the site, and the site hears nothing", async () => {
    const site = fakeSite();
    const env = connectedEnv();
    const { viewer, project } = await as("reader@test.invalid");
    expect(
      await refusal(
        autosave(env.DB, project, viewer, "post-one", { source: "x", baseVersion: null }),
      ),
    ).toBe(403);
    expect(
      await refusal(
        writeToSite(
          env,
          project,
          viewer,
          "post-one",
          { action: "save", source: "x", expectedVersion: null },
          site.fetch,
        ),
      ),
    ).toBe(403);
    expect(site.requests).toEqual([]);
  });
});

describe("PLANT: an Editor publishes", () => {
  it("is refused for publish, schedule and unpublish before any request", async () => {
    const site = fakeSite();
    const env = connectedEnv();
    const version = await seed(site, env);
    site.requests.length = 0;
    const { viewer, project } = await as("editor@test.invalid");
    for (const request of [
      { action: "publish" as const, expectedVersion: version },
      { action: "schedule" as const, expectedVersion: version, publishAt: "2030-01-01T00:00:00Z" },
      { action: "unpublish" as const, expectedVersion: version },
    ]) {
      expect(
        await refusal(writeToSite(env, project, viewer, "post-one", request, site.fetch)),
        request.action,
      ).toBe(403);
    }
    expect(site.requests).toEqual([]);
  });

  it("is refused when the change would alter a live post, since that is a publish", async () => {
    const site = fakeSite();
    const env = connectedEnv();
    const version = await seed(site, env, "published");
    site.requests.length = 0;
    const { viewer, project } = await as("editor@test.invalid");
    expect(
      await refusal(
        writeToSite(
          env,
          project,
          viewer,
          "post-one",
          { action: "save", source: "# Changed live\n", expectedVersion: version },
          site.fetch,
        ),
      ),
    ).toBe(403);
    expect(writesTo(site)).toEqual([]);
    expect(site.adapter.store.get("post-one")!.doc.source).toBe("# One\n");
  });

  it("lets an Editor save a draft, and records who did it", async () => {
    const site = fakeSite();
    const env = connectedEnv();
    const version = await seed(site, env);
    const { viewer, project } = await as("editor@test.invalid");
    const outcome = await writeToSite(
      env,
      project,
      viewer,
      "post-one",
      { action: "save", source: "# One, edited\n", expectedVersion: version },
      site.fetch,
    );
    expect(outcome).toMatchObject({ ok: true, status: "draft" });
    const change = await testEnv.DB.prepare(
      "SELECT person_id, action, version_before FROM changes WHERE id = ?",
    )
      .bind(outcome.ok ? outcome.changeId : "")
      .first();
    expect(change).toEqual({ person_id: viewer.id, action: "save", version_before: version });
  });
});

describe("PLANT: a stale expectedVersion", () => {
  it("is refused by the site, reported as a conflict, and the person's draft is kept", async () => {
    const site = fakeSite();
    const env = connectedEnv();
    const version = await seed(site, env);
    const { viewer, project } = await as("owner@test.invalid");
    // Someone else moves the post on.
    const moved = await writeToSite(
      env,
      project,
      viewer,
      "post-one",
      { action: "save", source: "# Moved\n", expectedVersion: version },
      site.fetch,
    );
    expect(moved.ok).toBe(true);

    await autosave(env.DB, project, viewer, "post-one", {
      source: "# My edit\n",
      baseVersion: version,
    });
    const stale = await writeToSite(
      env,
      project,
      viewer,
      "post-one",
      { action: "save", source: "# My edit\n", expectedVersion: version },
      site.fetch,
    );
    expect(stale).toMatchObject({ ok: false, reason: "conflict" });
    expect(site.adapter.store.get("post-one")!.doc.source).toBe("# Moved\n");
    expect((await readDraft(env.DB, project, viewer, "post-one"))?.source).toBe("# My edit\n");
  });

  it("refuses a create over a slug the site already holds", async () => {
    const site = fakeSite();
    const env = connectedEnv();
    await seed(site, env);
    const { viewer, project } = await as("owner@test.invalid");
    const clobber = await writeToSite(
      env,
      project,
      viewer,
      "post-one",
      { action: "save", source: "# Clobber\n", expectedVersion: null },
      site.fetch,
    );
    expect(clobber).toMatchObject({ ok: false, reason: "conflict" });
  });
});

describe("the Owner's writes", () => {
  it("publish, index the result, record the change, and clear the draft that was sent", async () => {
    const site = fakeSite();
    const env = connectedEnv();
    const version = await seed(site, env);
    const { viewer, project } = await as("owner@test.invalid");
    await autosave(env.DB, project, viewer, "post-one", {
      source: "# One, final\n",
      baseVersion: version,
    });
    const outcome = await writeToSite(
      env,
      project,
      viewer,
      "post-one",
      { action: "publish", expectedVersion: version, source: "# One, final\n" },
      site.fetch,
    );
    expect(outcome).toMatchObject({ ok: true, status: "published" });
    expect(site.adapter.store.get("post-one")!.doc.source).toBe("# One, final\n");
    expect(await readDraft(env.DB, project, viewer, "post-one")).toBeNull();
    const indexed = await testEnv.DB.prepare(
      "SELECT status, title FROM site_items WHERE project_id = ? AND item_id = ?",
    )
      .bind(projectId, "post-one")
      .first();
    expect(indexed).toEqual({ status: "published", title: "One, final" });
    const count = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM changes").first<{
      n: number;
    }>();
    expect(count!.n).toBe(2);
  });
});

describe("the site's limiter refuses the read after a write", () => {
  it("still announces the publication, and logs a warning rather than an error", async () => {
    const site = fakeSite();
    const env = connectedEnv();
    const version = await seed(site, env);
    const { viewer, project } = await as("owner@test.invalid");
    await testEnv.DB.prepare(
      "INSERT INTO social_accounts (key, name, platform, kind, handle, project_id) VALUES ('k', 'Example', 'bluesky', 'brand', 'x', ?)",
    )
      .bind(projectId)
      .run();
    let published = false;
    const limited = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (published && request.method === "GET")
        return Response.json(
          { error: "rate-limited", message: "Too many requests." },
          { status: 429 },
        );
      if (new URL(request.url).pathname.endsWith("/publish")) published = true;
      return site.fetch(request);
    }) as typeof fetch;
    const errors = vi.spyOn(console, "error");
    const warnings = vi.spyOn(console, "warn");
    const outcome = await writeToSite(
      env,
      project,
      viewer,
      "post-one",
      { action: "publish", expectedVersion: version, source: "# Two\n" },
      limited,
    );
    expect(outcome).toMatchObject({ ok: true, status: "published" });
    const event = await testEnv.DB.prepare("SELECT title, url FROM social_events").first();
    // A first publication's address is not known until the site is read, which the refresh does.
    expect(event).toEqual({ title: "One", url: "" });
    expect(errors).not.toHaveBeenCalled();
    expect(JSON.stringify(warnings.mock.calls)).toContain("index.after-write-failed");
    warnings.mockRestore();
    await refreshIndex(env, { id: project.id, site: project.site }, site.fetch);
    expect(await testEnv.DB.prepare("SELECT title, url FROM social_events").first()).toEqual({
      title: "Two",
      url: `${SITE_ORIGIN}/blog/post-one`,
    });
    errors.mockRestore();
  });
});

describe("the site's limiter refuses a write", () => {
  it("says to try again in a minute", async () => {
    const env = connectedEnv();
    const { viewer, project } = await as("owner@test.invalid");
    const refusing = (async () =>
      Response.json(
        { error: "rate-limited", message: "Too many requests." },
        { status: 429 },
      )) as typeof fetch;
    const site = fakeSite();
    const outcome = await writeToSite(
      env,
      project,
      viewer,
      "post-one",
      { action: "save", source: "# One\n", expectedVersion: null },
      (async (input: RequestInfo | URL, init?: RequestInit) =>
        new Request(input, init).method === "GET"
          ? site.fetch(input, init)
          : refusing(input, init)) as typeof fetch,
    );
    expect(outcome).toMatchObject({ ok: false, reason: "failed" });
    expect(outcome).toMatchObject({ message: expect.stringContaining("try again in a minute") });
  });
});

describe("missing alt text blocks a publish (Dustin approved, 2026-10-31)", () => {
  it("refuses a publish naming each image with no alt text, before the site is asked, and publishes once they have it", async () => {
    const site = fakeSite();
    const env = connectedEnv();
    const { viewer, project } = await as("owner@test.invalid");
    const bare =
      '---\ntitle: Figures\n---\n\n![](/media/chart.png)\n\n![A map of the survey plots](/media/map.png)\n\n:::figure{src="/media/photo.png" alt=""}\n:::\n';
    const saved = await writeToSite(
      env,
      project,
      viewer,
      "post-one",
      { action: "save", source: bare, expectedVersion: null },
      site.fetch,
    );
    if (!saved.ok) throw new Error(saved.message);
    const before = writesTo(site).length;

    const refused = await writeToSite(
      env,
      project,
      viewer,
      "post-one",
      { action: "publish", expectedVersion: saved.version },
      site.fetch,
    );
    expect(refused).toMatchObject({ ok: false, reason: "refused" });
    expect(!refused.ok && refused.message).toContain("/media/chart.png (line 5)");
    expect(!refused.ok && refused.message).toContain("/media/photo.png (line 9)");
    expect(!refused.ok && refused.message).not.toContain("map.png");
    expect(writesTo(site).length).toBe(before);
    expect((await site.adapter.content.get("post-one"))?.status).toBe("draft");

    const fixed = bare
      .replace("![](", "![A bar chart of visits](")
      .replace('alt=""', 'alt="An open field notebook"');
    expect(
      await writeToSite(
        env,
        project,
        viewer,
        "post-one",
        { action: "publish", expectedVersion: saved.version, source: fixed },
        site.fetch,
      ),
    ).toMatchObject({ ok: true, status: "published" });
  });
});
