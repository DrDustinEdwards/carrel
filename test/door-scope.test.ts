// The two doors (design decision 7). The browser door is desk.dustinedwards.info

import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

import { carrelDesk } from "@dustinedwards/site-runtime/sites";

import { aiDoor, apiHandler } from "~/lib/mcp/door";
import { runSignedInCrawl, type DeskAs } from "~/lib/signed-in-crawl.server";

import { admit } from "../workers/gate";
import { nonceFor, withSecurityHeaders } from "../workers/security-headers";
import { addProject, testEnv } from "./env";
import { modernRequest, readMessage } from "./mcp-client";
import { connectedEnv, fakeSite } from "./site";

import {
  CLIENT_ID,
  DOOR,
  REDIRECT,
  RESOURCE,
  SAAS_CLIENT,
  VERIFIER,
  callTool,
  door,
  doorEnv,
  expectNotRun,
  fakeAccess,
  s256,
  setupDoor,
  signIn,
  tokenFor,
} from "./door-support";

setupDoor();

describe("least scope", () => {
  async function seeded() {
    await addProject("de-info", "dustinedwards");
    const site = fakeSite();
    await site.adapter.content.saveDraft("post-one", {
      source: "---\ntitle: One\n---\nWords.\n",
      expectedVersion: null,
      changeId: "seed",
    });
    vi.stubGlobal("fetch", site.fetch);
    return connectedEnv({
      ACCESS_SAAS_CLIENT_ID: SAAS_CLIENT,
      ACCESS_SAAS_CLIENT_SECRET: "saas-secret",
    });
  }

  /** A flag from a read-only grant: the tool is unknown to it, nothing runs and no finding is stored. */
  async function expectFlagRefused(token: string, env: Env) {
    expectNotRun(
      await callTool(
        token,
        "carrel_add_finding",
        { project: "de-info", item: "post-one", message: "A flag." },
        env,
      ),
    );
    expect(await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM findings").first()).toEqual({
      n: 0,
    });
  }

  it("PLANT: a client that asks only to read gets read: reads work, the write tools are not listed, and a write runs nothing (T7)", async () => {
    const { final } = await signIn(undefined, { scope: "carrel.read" });
    const token = await tokenFor(final.searchParams.get("code")!);
    const env = await seeded();
    expect((await callTool(token, "carrel_list_projects", {}, env)).result).toMatchObject({
      structuredContent: { projects: [{ slug: "de-info" }] },
    });
    const listed = await door(
      modernRequest(8, "tools/list", {}, { Authorization: `Bearer ${token}` }),
      env,
    );
    const names = (
      (await readMessage(listed)).result as unknown as { tools: { name: string }[] }
    ).tools.map((t) => t.name);
    expect(names).toContain("carrel_read_item");
    expect(names).not.toContain("carrel_add_finding");
    await expectFlagRefused(token, env);
  });

  it("PLANT: the person narrows a client's write request to reading only on the consent page", async () => {
    const { final } = await signIn(undefined, { decision: "read-only" });
    const token = await tokenFor(final.searchParams.get("code")!);
    const env = await seeded();
    await expectFlagRefused(token, env);
  });

  // A client still sending the legacy scope carrel is asked for both, as its first consent was.
  it.each(["carrel.read carrel.write", "carrel"])(
    "a client that asked to write (%s), and was allowed, can write",
    async (scope) => {
      const { final } = await signIn(undefined, { scope });
      const token = await tokenFor(final.searchParams.get("code")!);
      const env = await seeded();
      expect(
        (
          await callTool(
            token,
            "carrel_add_finding",
            { project: "de-info", item: "post-one", message: "A flag." },
            env,
          )
        ).result,
      ).toMatchObject({ structuredContent: { flagged: true } });
    },
  );

  it("PLANT: a client that asks for no scope gets reading only unless the person ticks write on the consent page", async () => {
    const { final } = await signIn(undefined, { scope: "" });
    const token = await tokenFor(final.searchParams.get("code")!);
    const env = await seeded();
    await expectFlagRefused(token, env);
    // The same request, with the box ticked by the person, can write.
    const ticked = await signIn(undefined, { scope: "", decision: "tick-write" });
    const writer = await tokenFor(ticked.final.searchParams.get("code")!);
    expect(
      (
        await callTool(
          writer,
          "carrel_add_finding",
          { project: "de-info", item: "post-one", message: "Another." },
          env,
        )
      ).result,
    ).toMatchObject({ structuredContent: { flagged: true } });
  });

  it("PLANT: a token from a grant with an earlier scope name (carrel, carrel:write) can still write; carrel:read cannot", async () => {
    // The provider hands the handler the grant's own scope, and a refresh keeps it (it only narrows a
    // requested scope to the grant's), so an old connection arrives with ["carrel"] until it signs in again.
    await seeded();
    const owner = await testEnv.DB.prepare(
      "SELECT id FROM people WHERE email = 'owner@test.invalid'",
    ).first<{ id: number }>();
    const call = async (scope: string[]) => {
      const ctx = Object.assign(createExecutionContext(), {
        props: {
          personId: owner!.id,
          email: "owner@test.invalid",
          client: "Claude",
          clientId: CLIENT_ID,
        },
        // As the provider sets it, so the SDK's scope challenge reads the grant's own scopes.
        auth: { audience: RESOURCE, scope, token: "opaque-token", clientId: CLIENT_ID },
      });
      const env = connectedEnv({
        ACCESS_SAAS_CLIENT_ID: SAAS_CLIENT,
        ACCESS_SAAS_CLIENT_SECRET: "saas-secret",
      });
      return apiHandler.fetch(
        modernRequest(1, "tools/call", {
          name: "carrel_add_finding",
          arguments: { project: "de-info", item: "post-one", message: `As ${scope.join(" ")}.` },
        }),
        env,
        ctx,
      );
    };
    expect((await readMessage(await call(["carrel"]))).result).toMatchObject({
      structuredContent: { flagged: true },
    });
    expect((await readMessage(await call(["carrel:read", "carrel:write"]))).result).toMatchObject({
      structuredContent: { flagged: true },
    });
    const readOnly = await readMessage(await call(["carrel:read"]));
    expect(
      readOnly.error ?? (readOnly.result as { isError?: boolean } | undefined)?.isError,
    ).toBeTruthy();
  });
});

describe("the token's audience", () => {
  it("PLANT: an authorization asking for another server's resource gets no code", async () => {
    const access = fakeAccess(() => ({}));
    vi.stubGlobal("fetch", access.fetch);
    const authorize = new URL(`${DOOR}/authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: "s",
      code_challenge: await s256(VERIFIER),
      code_challenge_method: "S256",
      scope: "carrel:read",
      resource: "https://mcp.dustinedwards.info/mcp",
    }).toString();
    const response = await door(new Request(authorize));
    // Refused to the client's own callback with invalid_target, and no code.
    expect(response.status).toBe(302);
    const back = new URL(response.headers.get("Location")!);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("error")).toBe("invalid_target");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("PLANT: a token that reached the handler for any other audience is refused before the tools", async () => {
    const owner = await testEnv.DB.prepare(
      "SELECT id FROM people WHERE email = 'owner@test.invalid'",
    ).first<{ id: number }>();
    const call = (audience: string) => {
      const ctx = Object.assign(createExecutionContext(), {
        props: {
          personId: owner!.id,
          email: "owner@test.invalid",
          client: "Claude",
          clientId: CLIENT_ID,
        },
        auth: { audience, scope: ["carrel.read"] },
      });
      return apiHandler.fetch(
        modernRequest(1, "tools/call", { name: "carrel_list_projects", arguments: {} }),
        doorEnv(),
        ctx,
      );
    };
    expect((await call("https://mcp.dustinedwards.info/mcp")).status).toBe(401);
    expect((await call(`${DOOR}/other`)).status).toBe(401);
    expect((await call(RESOURCE)).status).toBe(200);
  });

  it("never passes the client's token on: the site only ever sees Carrel's own key", async () => {
    const { final } = await signIn();
    const token = await tokenFor(final.searchParams.get("code")!);
    await addProject("de-info", "dustinedwards");
    const site = fakeSite();
    await site.adapter.content.saveDraft("post-one", {
      source: "---\ntitle: One\n---\nWords.\n",
      expectedVersion: null,
      changeId: "seed",
    });
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      sent.push(`${request.headers.get("Authorization") ?? ""} ${request.url}`);
      return site.fetch(request);
    });
    const env = connectedEnv({
      ACCESS_SAAS_CLIENT_ID: SAAS_CLIENT,
      ACCESS_SAAS_CLIENT_SECRET: "saas-secret",
    });
    const { result } = await callTool(
      token,
      "carrel_read_item",
      { project: "de-info", item: "post-one" },
      env,
    );
    expect(result!.isError).toBeFalsy();
    expect(sent.length).toBeGreaterThan(0);
    for (const line of sent) expect(line).not.toContain(token);
  });
});

// The signed-in crawl (app/lib/signed-in-crawl.server.ts): Desk grades its own pages behind Access, in-process, as the
// Owner, and the AI door serves the report devkit's scoreboard reads. It must never pass with no one signed in, never
// send anything but a GET, and go through the door's own admission and headers.

type CrawlReport = {
  check: string;
  ref: string;
  sites: Record<string, { status: string; findings: { check: string; detail: string }[] }>;
};

async function crawlReport(): Promise<CrawlReport> {
  const response = await aiDoor(
    new Request("https://carrel-mcp.test/reports/signed-in-security.json"),
    testEnv,
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return (await response.json()) as CrawlReport;
}

describe("the signed-in crawl", () => {
  it("PLANT: with no Owner it reports error, never a pass; with one it GETs Desk's pages as the Owner through the door", async () => {
    const seen: string[] = [];
    const deskAs: DeskAs = async (request, viewer) => {
      const nonce = nonceFor(request);
      const page = await admit(request, viewer, async (req, who) => {
        seen.push(`${req.method} ${new URL(req.url).pathname} ${who.email}`);
        const missing = new URL(req.url).pathname === "/signed-in-crawl-404";
        return new Response(
          `<!doctype html><title>Desk</title><script nonce="${nonce}" src="/assets/app.js"></script>`,
          {
            status: missing ? 404 : 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        );
      });
      return withSecurityHeaders(page, request, nonce, testEnv);
    };

    const owners = (disabledAt: string | null) =>
      testEnv.DB.prepare("UPDATE people SET disabled_at = ? WHERE is_owner = 1")
        .bind(disabledAt)
        .run();
    await owners("2026-01-01T00:00:00Z");
    await runSignedInCrawl(testEnv, deskAs);
    const none = (await crawlReport()).sites[carrelDesk.origin];
    expect(none?.status).toBe("error");
    expect(none?.findings[0]?.detail).toMatch(/no active Owner/);

    await owners(null);
    await addProject("de-info", "dustinedwards");
    await runSignedInCrawl(testEnv, deskAs);
    const body = await crawlReport();
    expect(body.check).toBe("signed-in-security");
    expect(body.sites[carrelDesk.origin]?.status).not.toBe("error");
    expect(
      seen.every((line) => line.startsWith("GET ") && line.endsWith(" owner@test.invalid")),
    ).toBe(true);
    expect(seen.map((line) => line.split(" ")[1])).toEqual(
      expect.arrayContaining(["/", "/p/de-info", "/signed-in-crawl-404", "/assets/app.js"]),
    );
    // Findings only: no page body or cookie in the report.
    expect(JSON.stringify(body)).not.toMatch(/<title>|owner@test\.invalid/);
  });
});
