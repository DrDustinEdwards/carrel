// The two doors (design decision 7). The browser door is desk.dustinedwards.info

import { beforeEach, describe, expect, it } from "vitest";

import { testEnv } from "./env";

import { DOOR, RESOURCE, VERIFIER, callTool, door, doorEnv, s256, setupDoor } from "./door-support";

setupDoor();

const GROK_CALLBACK = "https://grok.com/connectors/oauth/callback";
let address = 0;

/** A registration from its own address unless one is given, so the per-address limit never leaks between tests. */
function register(body: Record<string, unknown>, from = `198.51.100.${(address += 1)}`) {
  return door(
    new Request(`${DOOR}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": from },
      body: JSON.stringify(body),
    }),
  );
}

const dayKey = () => `dcr-rate:all:${Math.floor(Date.now() / 86_400_000)}`;

describe("tightened registration", () => {
  beforeEach(async () => {
    await testEnv.OAUTH_KV.delete(dayKey());
  });

  it("registers a client whose callbacks are all on the allowlist, and the registration grants nothing", async () => {
    const response = await register({
      client_name: "Grok",
      redirect_uris: [GROK_CALLBACK],
      token_endpoint_auth_method: "none",
    });
    const body = (await response.json()) as Record<string, unknown>;
    expect(response.status, JSON.stringify(body)).toBe(201);
    expect(body.redirect_uris).toEqual([GROK_CALLBACK]);
    // No token, no scope, no grant: a client id and nothing it can use on its own.
    expect(body.access_token).toBeUndefined();
    expect(body.scope).toBeUndefined();
    expect((await callTool(String(body.client_id), "carrel_list_projects")).status).toBe(401);
    const machine = await door(
      new Request(`${DOOR}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: String(body.client_id),
        }),
      }),
    );
    expect(machine.status).toBe(400);
  });

  it("PLANT: a callback off the allowlist, a prefix of one, a pattern or localhost is refused", async () => {
    for (const uri of [
      "https://evil.example/callback",
      `${GROK_CALLBACK}/x`,
      "https://grok.com/connectors/oauth/callback?next=https://evil.example",
      "http://127.0.0.1:3000/callback",
      "https://grok.com/",
    ]) {
      const response = await register({ redirect_uris: [uri] });
      expect(response.status, uri).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("invalid_redirect_uri");
    }
    // One bad callback among good ones spoils the registration.
    expect(
      (await register({ redirect_uris: [GROK_CALLBACK, "https://evil.example/callback"] })).status,
    ).toBe(400);
  });

  it("an exact callback added in DCR_REDIRECT_URIS is allowed, and only that one", async () => {
    const extra = "https://chatgpt.com/connector/oauth/abc123";
    const env = { ...doorEnv(), DCR_REDIRECT_URIS: `${extra} http://insecure.example/cb` } as Env;
    const ok = await door(
      new Request(`${DOOR}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.200" },
        body: JSON.stringify({ redirect_uris: [extra] }),
      }),
      env,
    );
    expect(ok.status).toBe(201);
    for (const uri of [`${extra}x`, "http://insecure.example/cb"]) {
      const refused = await door(
        new Request(`${DOOR}/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.201" },
          body: JSON.stringify({ redirect_uris: [uri] }),
        }),
        env,
      );
      expect(refused.status, uri).toBe(400);
    }
  });

  it("a client asking for client_credentials is registered without it, and the implicit flow is still refused", async () => {
    const asked = await register({
      redirect_uris: [GROK_CALLBACK],
      grant_types: ["authorization_code", "client_credentials"],
    });
    expect(asked.status).toBe(201);
    expect(((await asked.json()) as { grant_types: string[] }).grant_types).toEqual([
      "authorization_code",
    ]);
    expect(
      (await register({ redirect_uris: [GROK_CALLBACK], response_types: ["token"] })).status,
    ).toBe(400);
  });

  it("PLANT: registration is rate limited per address, and in all per day", async () => {
    const from = "192.0.2.50";
    for (let i = 0; i < 5; i += 1)
      expect((await register({ redirect_uris: [GROK_CALLBACK] }, from)).status).toBe(201);
    const limited = await register({ redirect_uris: [GROK_CALLBACK] }, from);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("3600");
    // Refused attempts count too: an allowlist miss is not a free probe.
    await testEnv.OAUTH_KV.put(dayKey(), "30");
    expect((await register({ redirect_uris: [GROK_CALLBACK] })).status).toBe(429);
  });

  it("a registered client gets the consent page every time, saying its name is its own claim", async () => {
    const registered = (await (
      await register({
        client_name: "Grok",
        redirect_uris: [GROK_CALLBACK],
        token_endpoint_auth_method: "none",
      })
    ).json()) as { client_id: string };
    const authorize = new URL(`${DOOR}/authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: registered.client_id,
      redirect_uri: GROK_CALLBACK,
      state: "s",
      code_challenge: await s256(VERIFIER),
      code_challenge_method: "S256",
      scope: "carrel:read carrel:write",
      resource: RESOURCE,
    }).toString();
    for (let i = 0; i < 2; i += 1) {
      const page = await door(new Request(authorize));
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("Allow Grok to use Carrel?");
      expect(html).toContain("registered itself, so its name is its own claim");
      expect(html).toContain('name="allow_write" value="1" checked');
    }
  });
});
