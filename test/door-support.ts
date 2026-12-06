// What the door tests share: the fake Access, the sign-in walk through the consent page, and the helpers that drive both doors.

import { createExecutionContext } from "cloudflare:test";
import { stubAccess } from "@dustinedwards/devkit/access";
import { beforeAll, beforeEach, expect, vi } from "vitest";

import { aiDoor } from "~/lib/mcp/door";

import { gate } from "../workers/gate";
import { addPerson, localKeys, resetDb, testEnv } from "./env";
import { MCP_HOST, modernRequest, readMessage, type ToolCallResult } from "./mcp-client";

export const TEAM = "https://test-team.cloudflareaccess.com";
export const BROWSER_AUD = "test-audience-tag";
export const SAAS_CLIENT = "carrel-saas-client";
const SAAS_ISSUER = `${TEAM}/cdn-cgi/access/sso/oidc/${SAAS_CLIENT}`;
export const DOOR = `https://${MCP_HOST}`;
export const CLIENT_ID = "https://client.test/oauth/claude-code.json";
export const REDIRECT = "https://client.test/callback";
export const RESOURCE = `${DOOR}/mcp`;
export const VERIFIER = "the-mcp-clients-own-pkce-verifier-0123456789abcdefghij";

type Access = Awaited<ReturnType<typeof stubAccess>>;
/** The keys Access signs with in these tests: `access` is the one the door trusts, `other` one it does not publish. */
/** A cookie jar: name to value. */
export type Jar = Map<string, string>;

export const keys = {} as { access: Access; other: Access };

/** Registers the hooks every door test file needs: the two stub Access keys and a fresh database. */
export function setupDoor() {
  beforeAll(async () => {
    keys.access = await stubAccess({
      issuer: TEAM,
      audience: BROWSER_AUD,
      email: "owner@test.invalid",
      install: false,
    });
    // A second stub signs with a key Access does not publish.
    keys.other = await stubAccess({
      issuer: TEAM,
      audience: BROWSER_AUD,
      email: "owner@test.invalid",
      install: false,
    });
  });

  beforeEach(async () => {
    await resetDb();
    await addPerson("owner@test.invalid", { owner: true });
    await addPerson("reviewer@test.invalid", { reviewer: true });
    await addPerson("gone@test.invalid", { disabled: true });
  });
}

export const doorEnv = (): Env => ({
  ...testEnv,
  ACCESS_SAAS_CLIENT_ID: SAAS_CLIENT,
  ACCESS_SAAS_CLIENT_SECRET: "saas-secret",
});

export function accessToken(aud: string, email = "owner@test.invalid", signer = keys.access) {
  return signer.token({ aud, email });
}

export async function browser(path: string, jwt: string) {
  let rendered = false;
  const response = await gate(
    new Request(`https://carrel.test${path}`, { headers: { "Cf-Access-Jwt-Assertion": jwt } }),
    testEnv,
    async () => {
      rendered = true;
      return new Response("inside");
    },
    localKeys(keys.access.jwk),
  );
  return { status: response.status, rendered };
}

function remember(jar: Jar, response: Response) {
  for (const cookie of response.headers.getSetCookie()) {
    const [pair] = cookie.split(";");
    const at = pair!.indexOf("=");
    jar.set(pair!.slice(0, at), pair!.slice(at + 1));
  }
}

function cookieHeader(jar: Jar): string {
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

export async function s256(value: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export type IdClaims = {
  email?: string;
  nonce?: string;
  aud?: string;
  iss?: string;
  signer?: Access;
  email_verified?: boolean;
};

/** The fake Access for SaaS (and the client's CIMD document), behind the stubbed fetch. */
export function fakeAccess(claims: (nonce: string) => IdClaims) {
  let nonce = "";
  const seen: string[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push(`${request.method} ${request.url}`);
    if (request.url === CLIENT_ID) {
      return Response.json({
        client_id: CLIENT_ID,
        client_name: "Claude Code",
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
    }
    if (request.url === `${SAAS_ISSUER}/jwks`) return Response.json({ keys: [keys.access.jwk] });
    if (request.url === `${SAAS_ISSUER}/token` && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      if (
        form.get("client_secret") !== "saas-secret" ||
        form.get("code") !== "access-code" ||
        !form.get("code_verifier")
      )
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      const c = claims(nonce);
      const idToken = await (c.signer ?? keys.access).token({
        email: c.email ?? "owner@test.invalid",
        nonce: c.nonce ?? nonce,
        iss: c.iss ?? SAAS_ISSUER,
        aud: c.aud ?? SAAS_CLIENT,
        ...(c.email_verified === undefined ? {} : { email_verified: c.email_verified }),
      });
      return Response.json({
        id_token: idToken,
        access_token: "access-access-token",
        token_type: "Bearer",
      });
    }
    throw new Error(`the fake Access does not answer ${request.method} ${request.url}`);
  });
  return { fetch, seen, setNonce: (n: string) => (nonce = n) };
}

export async function door(request: Request, env: Env = doorEnv()) {
  return aiDoor(request, env, createExecutionContext());
}

/**
 * Walks the whole sign-in. Returns the final redirect to the client (with a code, or an error), and
 * the Access authorization URL the browser was sent to.
 */
export async function signIn(
  claims: (nonce: string) => IdClaims = () => ({}),
  opts: {
    decision?: "approve" | "deny" | "read-only" | "tick-write";
    accessError?: boolean;
    scope?: string;
    resource?: string;
  } = {},
) {
  const access = fakeAccess(claims);
  vi.stubGlobal("fetch", access.fetch);
  const jar: Jar = new Map();
  const authorize = new URL(`${DOOR}/authorize`);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    state: "client-state",
    code_challenge: await s256(VERIFIER),
    code_challenge_method: "S256",
    scope: opts.scope ?? "carrel.read carrel.write",
    resource: opts.resource ?? RESOURCE,
  });
  // An empty scope means the client sent none at all.
  if (opts.scope === "") params.delete("scope");
  authorize.search = params.toString();
  const page = await door(new Request(authorize));
  expect(page.status, await page.clone().text()).toBe(200);
  // The consent page is HTML: untransformed, so Web Analytics cannot inject its beacon into it.
  expect(page.headers.get("cache-control")).toBe("private, no-store, no-transform");
  remember(jar, page);
  const html = await page.text();
  expect(html).toContain("Allow Claude Code to use Carrel?");
  expect(html).toContain("client.test");
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
  // As a browser would send it: the write box as the page set it, unticked for "read-only", ticked for "tick-write".
  const form = new URLSearchParams({
    handle,
    decision: opts.decision === "deny" ? "deny" : "approve",
  });
  if (
    opts.decision === "tick-write" ||
    (opts.decision !== "read-only" && /name="allow_write" value="1" checked/.test(html))
  )
    form.set("allow_write", "1");

  const approve = await door(
    new Request(`${DOOR}/authorize`, {
      method: "POST",
      headers: { Cookie: cookieHeader(jar), "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    }),
  );
  expect(approve.status).toBe(302);
  remember(jar, approve);
  const toAccess = new URL(approve.headers.get("Location")!);
  if (opts.decision === "deny") return { final: toAccess, toAccess: null, access };

  expect(toAccess.origin + toAccess.pathname).toBe(`${SAAS_ISSUER}/authorization`);
  access.setNonce(toAccess.searchParams.get("nonce")!);
  const back = new URL(`${DOOR}/callback`);
  back.searchParams.set("state", toAccess.searchParams.get("state")!);
  if (opts.accessError) back.searchParams.set("error", "access_denied");
  else back.searchParams.set("code", "access-code");
  const done = await door(new Request(back, { headers: { Cookie: cookieHeader(jar) } }));
  expect(done.status).toBe(302);
  return { final: new URL(done.headers.get("Location")!), toAccess, access };
}

export async function tokenFor(code: string): Promise<string> {
  const response = await door(
    new Request(`${DOOR}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: CLIENT_ID,
        code_verifier: VERIFIER,
        resource: RESOURCE,
      }),
    }),
  );
  const body = (await response.json()) as { access_token?: string };
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body.access_token!;
}

export async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  env?: Env,
): Promise<{ status: number; result?: ToolCallResult; challenge?: string | null }> {
  const response = await door(
    modernRequest(7, "tools/call", { name, arguments: args }, { Authorization: `Bearer ${token}` }),
    env,
  );
  if (response.status !== 200)
    return { status: response.status, challenge: response.headers.get("WWW-Authenticate") };
  return { status: 200, result: (await readMessage(response)).result as unknown as ToolCallResult };
}

/** A write tool a read grant is not listed (T7): the call is an unknown tool, so nothing runs and no step-up is offered. */
export function expectNotRun(answer: { status: number; result?: ToolCallResult }): void {
  expect(answer.status).toBe(200);
  expect(answer.result?.structuredContent).toBeUndefined();
}
