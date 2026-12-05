// Carrel holds scheduled posts (Dustin, 2026-12-05): a scheduled draft stays a draft on the site and a live post keeps
// its live text until the time comes, when publishDue sends it. Nothing the public may not see yet is on the site.
// Planted: a send the site refuses is kept on the schedule with its reason and is not tried again every minute.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { writeToSite } from "~/lib/content.server";
import { requireSiteProject } from "~/lib/projects.server";
import { publishDue } from "~/lib/publish-due.server";
import { heldFor } from "~/lib/schedules.server";
import { loader as editorLoader } from "~/routes/editor";
import { loader as projectLoader } from "~/routes/project";

import { addPerson, addProject, resetDb, testEnv } from "./env";
import { connectedEnv, nextSite, routeContext, viewerFor } from "./site";

const SLUG = "de-info";
const OWNER = "owner@test.invalid";
const AT = "2030-01-02T03:04:00.000Z";
const BEFORE = new Date("2030-01-02T03:03:00.000Z");
const AFTER = new Date("2030-01-02T03:05:00.000Z");

let env: Env;
let projectId: number;

beforeEach(async () => {
  await resetDb();
  await addPerson(OWNER, { owner: true });
  projectId = await addProject(SLUG, "dustinedwards");
  env = connectedEnv();
});

async function owner(site: ReturnType<typeof nextSite>) {
  vi.stubGlobal("fetch", site.fetch);
  const viewer = await viewerFor(OWNER);
  const project = await requireSiteProject(testEnv.DB, viewer, SLUG, "read");
  return { viewer, project };
}

async function draft(site: ReturnType<typeof nextSite>, source = "# Soon\n") {
  const { viewer, project } = await owner(site);
  const saved = await writeToSite(env, project, viewer, "post", {
    action: "save",
    source,
    expectedVersion: null,
  });
  if (!saved.ok) throw new Error(saved.message);
  return { viewer, project, version: saved.version };
}

async function live(site: ReturnType<typeof nextSite>) {
  const { viewer, project, version } = await draft(site, "# Live\n");
  const published = await writeToSite(env, project, viewer, "post", {
    action: "publish",
    expectedVersion: version,
  });
  if (!published.ok) throw new Error(published.message);
  return { viewer, project, version: published.version };
}

async function openEditor() {
  const context = await routeContext(env, OWNER);
  return (await editorLoader({
    request: new Request(`https://carrel.test/p/${SLUG}/e/post`),
    params: { project: SLUG, item: "post" },
    context,
  } as never)) as {
    status: string | null;
    publishAt: string | null;
    scheduleError: string | null;
    pendingUpdate: { publishAt: string; source: string } | null;
  };
}

async function listRow() {
  const context = await routeContext(env, OWNER);
  const list = await projectLoader({
    request: new Request(`https://carrel.test/p/${SLUG}`),
    params: { project: SLUG },
    context,
  } as never);
  return list.data?.rows.find((r) => r.id === "post");
}

describe("a scheduled draft", () => {
  it("stays a draft on the site until its time, then publishes", async () => {
    const site = nextSite();
    const { viewer, project, version } = await draft(site);
    const scheduled = await writeToSite(env, project, viewer, "post", {
      action: "schedule",
      expectedVersion: version,
      publishAt: AT,
    });
    expect(scheduled).toMatchObject({ ok: true });
    expect((await site.adapter.content.get("post"))?.status).toBe("draft");
    expect(await heldFor(testEnv.DB, projectId, "post")).toMatchObject({
      kind: "publish",
      publishAt: AT,
    });
    expect(await openEditor()).toMatchObject({ status: "scheduled", publishAt: AT });
    expect(await listRow()).toMatchObject({ status: "scheduled" });

    expect(await publishDue(env, BEFORE)).toMatchObject({ sent: 0 });
    expect((await site.adapter.content.get("post"))?.status).toBe("draft");

    expect(await publishDue(env, AFTER)).toMatchObject({ sent: 1 });
    expect(await site.adapter.content.get("post")).toMatchObject({
      status: "published",
      source: "# Soon\n",
    });
    expect(await heldFor(testEnv.DB, projectId, "post")).toBeNull();
    expect(await publishDue(env, AFTER)).toMatchObject({ sent: 0 });
  });

  it("goes back to a plain draft when unscheduled, and nothing is sent", async () => {
    const site = nextSite();
    const { viewer, project, version } = await draft(site);
    const scheduled = await writeToSite(env, project, viewer, "post", {
      action: "schedule",
      expectedVersion: version,
      publishAt: AT,
    });
    const canceled = await writeToSite(env, project, viewer, "post", {
      action: "unschedule",
      expectedVersion: scheduled.ok ? scheduled.version : "",
    });
    expect(canceled).toMatchObject({ ok: true, status: "draft" });
    expect(await heldFor(testEnv.DB, projectId, "post")).toBeNull();
    expect(await publishDue(env, AFTER)).toMatchObject({ sent: 0 });
    expect((await site.adapter.content.get("post"))?.status).toBe("draft");
  });
});

describe("a scheduled update to a live post", () => {
  it("keeps the live text until its time, then replaces it", async () => {
    const site = nextSite();
    const { viewer, project, version } = await live(site);
    const scheduled = await writeToSite(env, project, viewer, "post", {
      action: "schedule",
      expectedVersion: version,
      publishAt: AT,
      source: "# Live, updated\n",
    });
    expect(scheduled).toMatchObject({ ok: true, status: "published" });
    expect(await site.adapter.content.get("post")).toMatchObject({
      status: "published",
      source: "# Live\n",
    });
    expect(await openEditor()).toMatchObject({
      status: "published",
      pendingUpdate: { publishAt: AT, source: "# Live, updated\n" },
    });
    expect((await listRow())?.scheduledUpdate?.publishAt).toBe(AT);

    expect(await publishDue(env, BEFORE)).toMatchObject({ sent: 0 });
    expect((await site.adapter.content.get("post"))?.source).toBe("# Live\n");

    expect(await publishDue(env, AFTER)).toMatchObject({ sent: 1 });
    expect(await site.adapter.content.get("post")).toMatchObject({
      status: "published",
      source: "# Live, updated\n",
    });
    expect(await heldFor(testEnv.DB, projectId, "post")).toBeNull();
  });

  it("is dropped when the post is taken down first", async () => {
    const site = nextSite();
    const { viewer, project, version } = await live(site);
    const scheduled = await writeToSite(env, project, viewer, "post", {
      action: "schedule",
      expectedVersion: version,
      publishAt: AT,
      source: "# Live, updated\n",
    });
    const down = await writeToSite(env, project, viewer, "post", {
      action: "unpublish",
      expectedVersion: scheduled.ok ? scheduled.version : "",
    });
    expect(down).toMatchObject({ ok: true });
    expect(await heldFor(testEnv.DB, projectId, "post")).toBeNull();
    expect(await publishDue(env, AFTER)).toMatchObject({ sent: 0 });
    expect((await site.adapter.content.get("post"))?.status).not.toBe("published");
  });
});

describe("a send the site refuses", () => {
  it("PLANT: keeps the reason on the schedule, shows it, and is not tried again", async () => {
    const site = nextSite();
    const { viewer, project, version } = await draft(site);
    await writeToSite(env, project, viewer, "post", {
      action: "schedule",
      expectedVersion: version,
      publishAt: AT,
    });
    // The person who scheduled it loses access before its time.
    await testEnv.DB.prepare("UPDATE people SET disabled_at = ? WHERE email = ?")
      .bind("2030-01-01T00:00:00Z", OWNER)
      .run();
    site.requests.length = 0;
    const first = await publishDue(env, AFTER);
    const held = await heldFor(testEnv.DB, projectId, "post");
    expect(first).toMatchObject({ refused: 1 });
    expect(held?.error).toBeTruthy();
    expect(site.requests.filter((r) => !r.startsWith("GET"))).toEqual([]);
    expect(await publishDue(env, AFTER)).toMatchObject({ sent: 0, refused: 0 });
    expect((await site.adapter.content.get("post"))?.status).toBe("draft");

    // Shown to the Owner once they are back, with the reason.
    await testEnv.DB.prepare("UPDATE people SET disabled_at = NULL WHERE email = ?")
      .bind(OWNER)
      .run();
    expect((await openEditor()).scheduleError).toBe(held?.error);
  });
});
