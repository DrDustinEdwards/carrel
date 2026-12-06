// The two doors (design decision 7). The browser door is desk.dustinedwards.info
// behind Access; the AI door is carrel-mcp.dustinedwards.info, an OAuth authorization server of its
// own with Cloudflare Access for SaaS as the sign-in. They are told apart by hostname, never by email.
//
// The AI door is driven end to end here: a CIMD client, the consent page, Access's sign-in (a fake
// Access for SaaS: its token and keys endpoints, answered through the stubbed fetch), the token
// endpoint, and a tool call with the token. Each planted refusal must end without a grant.

import { describe, expect, it, vi } from "vitest";

import { isMcpHost } from "~/lib/mcp/door";

import { addPerson, addProject, share, testEnv } from "./env";
import { modernRequest } from "./mcp-client";
import { connectedEnv, fakeSite } from "./site";

import {
  keys,
  BROWSER_AUD,
  CLIENT_ID,
  DOOR,
  type IdClaims,
  REDIRECT,
  RESOURCE,
  SAAS_CLIENT,
  TEAM,
  accessToken,
  browser,
  callTool,
  door,
  doorEnv,
  setupDoor,
  signIn,
  tokenFor,
} from "./door-support";

setupDoor();

describe("the browser door", () => {
  it("lets the browser's Access token in", async () => {
    expect(await browser("/", await accessToken(BROWSER_AUD))).toEqual({
      status: 200,
      rendered: true,
    });
  });

  it("PLANT: a token from any other Access application is refused, the retired MCP Access app's included", async () => {
    expect(await browser("/", await accessToken("test-mcp-audience-tag"))).toEqual({
      status: 403,
      rendered: false,
    });
  });

  it("PLANT: a reviewer is refused at the browser door", async () => {
    expect(await browser("/", await accessToken(BROWSER_AUD, "reviewer@test.invalid"))).toEqual({
      status: 403,
      rendered: false,
    });
  });

  it("PLANT: /mcp on the browser's host is a page behind Access like any other, never the AI door", async () => {
    expect(isMcpHost(new Request("https://carrel.test/mcp"), testEnv)).toBe(false);
    expect(await browser("/mcp", "")).toEqual({ status: 403, rendered: false });
  });
});

describe("which door", () => {
  it("is decided by the hostname alone", () => {
    expect(isMcpHost(new Request(`${DOOR}/mcp`), testEnv)).toBe(true);
    expect(isMcpHost(new Request(`${DOOR}/p/x/e/y`), testEnv)).toBe(true);
    expect(isMcpHost(new Request(`https://CARREL-MCP.test/mcp`), testEnv)).toBe(true);
    for (const url of [
      "https://carrel.test/mcp",
      "https://carrel-mcp.test.evil.example/mcp",
      "https://evil.example/carrel-mcp.test/mcp",
      "http://carrel-mcp.test:8443/mcp",
    ]) {
      expect(isMcpHost(new Request(url), testEnv), url).toBe(false);
    }
  });
});

describe("the AI door's OAuth surface", () => {
  it("answers /mcp without a token with a Bearer challenge that points at its metadata", async () => {
    const response = await door(modernRequest(1, "tools/list"));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${DOOR}/.well-known/oauth-protected-resource/mcp"`,
    );
    const meta = (await (
      await door(new Request(`${DOOR}/.well-known/oauth-protected-resource/mcp`))
    ).json()) as Record<string, unknown>;
    expect(meta).toMatchObject({ resource: RESOURCE, authorization_servers: [DOOR] });
  });

  it("advertises CIMD, the tightened registration endpoint, and the two scopes", async () => {
    const meta = (await (
      await door(new Request(`${DOOR}/.well-known/oauth-authorization-server`))
    ).json()) as Record<string, unknown>;
    expect(meta.client_id_metadata_document_supported).toBe(true);
    expect(meta.registration_endpoint).toBe(`${DOOR}/register`);
    expect(meta.scopes_supported).toEqual(["carrel.read", "carrel.write"]);
    expect(String(meta.issuer).replace(/\/+$/, "")).toBe(DOOR);
  });

  // The deploy's live gate (devkit's worker-deploy.yml) polls this until it names the commit it shipped. It is
  // outside Access, so a failing check's detail (an item id, a post's text) must never reach it, only its name.
  it("/health is the shared answer with the deployed commit, naming a failing check but never its detail", async () => {
    const sha = "4df127439ed3aa19aef8e350ab6311957b8f8611";
    await testEnv.DB.prepare(
      "INSERT INTO health_state (check_name, ok, detail, changed_at) VALUES ('social-templates', 0, 'private post text', '2026-10-31T00:00:00Z')",
    ).run();
    const live = await door(new Request(`${DOOR}/health`), {
      ...doorEnv(),
      DEPLOY_SHA: sha,
    } as Env);
    expect(live.status).toBe(200);
    const text = await live.text();
    expect(text).not.toContain("private post text");
    expect(JSON.parse(text)).toMatchObject({
      db: "up",
      sha,
      checks: expect.arrayContaining([
        { name: "alerts", status: "warn", detail: "Failing: social-templates." },
      ]),
    });
    // A manual deploy sets no DEPLOY_SHA, and a value that is not a sha is never echoed.
    expect(
      await (
        await door(new Request(`${DOOR}/health`), { ...doorEnv(), DEPLOY_SHA: "<script>" } as Env)
      ).json(),
    ).not.toHaveProperty("sha");
  });

  it("PLANT: never serves Carrel's pages", async () => {
    for (const path of ["/", "/p/de-info", "/p/de-info/e/post-one/unpublish", "/social"]) {
      expect((await door(new Request(`${DOOR}${path}`))).status, path).toBe(404);
    }
  });

  it("PLANT: stays shut until the Access for SaaS app is configured", async () => {
    const response = await door(
      new Request(`${DOOR}/authorize?client_id=${encodeURIComponent(CLIENT_ID)}`),
      testEnv,
    );
    expect(response.status).toBe(503);
  });
});

describe("signing in through Access for SaaS", () => {
  it("an Owner signs in, and the grant reaches the tools as that person, credited to the client", async () => {
    const { final, toAccess } = await signIn();
    expect(toAccess!.searchParams.get("client_id")).toBe(SAAS_CLIENT);
    expect(toAccess!.searchParams.get("redirect_uri")).toBe(`${DOOR}/callback`);
    expect(toAccess!.searchParams.get("code_challenge_method")).toBe("S256");
    expect(final.origin + final.pathname).toBe(REDIRECT);
    expect(final.searchParams.get("state")).toBe("client-state");
    const token = await tokenFor(final.searchParams.get("code")!);

    await addProject("de-info", "dustinedwards");
    const { result } = await callTool(token, "carrel_list_projects");
    expect(result!.structuredContent).toMatchObject({
      projects: [{ slug: "de-info", role: "owner" }],
    });

    // The client is credited by its CIMD name on what it writes.
    const site = fakeSite();
    await site.adapter.content.saveDraft("post-one", {
      source: "---\ntitle: One\n---\nWords.\n",
      expectedVersion: null,
      changeId: "seed",
    });
    const env = connectedEnv({
      ACCESS_SAAS_CLIENT_ID: SAAS_CLIENT,
      ACCESS_SAAS_CLIENT_SECRET: "saas-secret",
    });
    vi.stubGlobal("fetch", site.fetch);
    await callTool(
      token,
      "carrel_add_finding",
      { project: "de-info", item: "post-one", message: "A flag." },
      env,
    );
    expect(await testEnv.DB.prepare("SELECT message FROM findings").first()).toEqual({
      message: "A flag. (from Claude Code)",
    });
  });

  it("PLANT: OAuth is unchanged while an agent key is configured: the grant is still the person, an Owner here, never an agent", async () => {
    const { final } = await signIn();
    const token = await tokenFor(final.searchParams.get("code")!);
    await addProject("de-info", "dustinedwards");
    await addPerson("agent:grok");
    const withKey = connectedEnv({
      ACCESS_SAAS_CLIENT_ID: SAAS_CLIENT,
      ACCESS_SAAS_CLIENT_SECRET: "saas-secret",
      AGENT_KEY_GROK: "grok-test-key-0123456789abcdefghijklmnop",
    });
    const site = fakeSite();
    vi.stubGlobal("fetch", site.fetch);
    const { status, result } = await callTool(token, "carrel_list_projects", {}, withKey);
    expect(status).toBe(200);
    expect(result!.structuredContent).toMatchObject({
      projects: [{ slug: "de-info", role: "owner" }],
    });
    await callTool(
      token,
      "carrel_add_finding",
      { project: "de-info", item: "post-one", message: "A flag." },
      withKey,
    );
    expect(await testEnv.DB.prepare("SELECT message FROM findings").first()).toEqual({
      message: "A flag. (from Claude Code)",
    });
    // And a token that is not a grant is still refused by the provider, not read as an agent key.
    expect((await callTool("not-a-token", "carrel_list_projects", {}, withKey)).status).toBe(401);
  });

  it("PLANT: Access let someone in whom Carrel does not know: refused, no code", async () => {
    const { final } = await signIn(() => ({ email: "stranger@test.invalid" }));
    expect(final.searchParams.get("error")).toBe("access_denied");
    expect(final.searchParams.get("error_description")).toBe("This person is not in Carrel.");
    expect(final.searchParams.get("code")).toBeNull();
  });

  it("PLANT: a disabled person is refused at sign-in", async () => {
    const { final } = await signIn(() => ({ email: "gone@test.invalid" }));
    expect(final.searchParams.get("error")).toBe("access_denied");
  });

  it("PLANT: an ID token with the wrong nonce, the wrong audience, a foreign key or an unverified email is refused", async () => {
    for (const claims of [
      { nonce: "replayed" },
      { aud: "some-other-saas-app" },
      { iss: `${TEAM}/cdn-cgi/access/sso/oidc/other` },
      { signer: keys.other },
      { email_verified: false },
    ] satisfies IdClaims[]) {
      const { final } = await signIn(() => claims);
      expect(final.searchParams.get("error"), JSON.stringify(claims)).toBe("access_denied");
      expect(final.searchParams.get("code")).toBeNull();
    }
  });

  it("PLANT: Access reporting an error, and a person who clicks Deny, end with access_denied", async () => {
    expect((await signIn(undefined, { accessError: true })).final.searchParams.get("error")).toBe(
      "access_denied",
    );
    const denied = await signIn(undefined, { decision: "deny" });
    expect(denied.final.searchParams.get("error")).toBe("access_denied");
    expect(denied.access.seen.some((s) => s.includes("/token"))).toBe(false);
  });

  it("PLANT: a person disabled after the grant loses the door at once", async () => {
    await addPerson("coauthor@test.invalid");
    const { final } = await signIn(() => ({ email: "coauthor@test.invalid" }));
    const token = await tokenFor(final.searchParams.get("code")!);
    expect((await callTool(token, "carrel_list_projects")).status).toBe(200);
    await testEnv.DB.prepare(
      "UPDATE people SET disabled_at = '2026-09-27T00:00:00Z' WHERE email = 'coauthor@test.invalid'",
    ).run();
    expect((await callTool(token, "carrel_list_projects")).status).toBe(403);
  });

  it("PLANT: a grant follows the person, not the email: the email moved to a new person row is refused", async () => {
    const { final } = await signIn();
    const token = await tokenFor(final.searchParams.get("code")!);
    expect((await callTool(token, "carrel_list_projects")).status).toBe(200);
    // The same email, now a different person (the row was replaced): the old grant must not carry over.
    await testEnv.DB.prepare(
      "UPDATE people SET id = id + 1000 WHERE email = 'owner@test.invalid'",
    ).run();
    expect((await callTool(token, "carrel_list_projects")).status).toBe(403);
  });

  it("PLANT: a reviewer signs in through the same door and is refused a publish", async () => {
    const { final } = await signIn(() => ({ email: "reviewer@test.invalid" }));
    const token = await tokenFor(final.searchParams.get("code")!);
    const id = await addProject("de-info", "dustinedwards");
    const reviewer = await testEnv.DB.prepare(
      "SELECT id FROM people WHERE email = 'reviewer@test.invalid'",
    ).first<{ id: number }>();
    await share(id, reviewer!.id, "reader");
    const { result } = await callTool(token, "carrel_publish_item", {
      project: "de-info",
      item: "post-one",
      expected_version: "v1",
    });
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: "A reviewer never publishes." }],
    });
  });

  it("PLANT: a forged or foreign bearer token is refused", async () => {
    expect((await callTool("not-a-token", "carrel_list_projects")).status).toBe(401);
    expect((await callTool(await accessToken(BROWSER_AUD), "carrel_list_projects")).status).toBe(
      401,
    );
  });
});
