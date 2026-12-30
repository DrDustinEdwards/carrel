// Planted problems for the health check: one email per change of state, never one per run, and an
// alert that fails to send is retried rather than lost.

import { PACKAGE_VERSION } from "@dustinedwards/site-api";
import { createExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { runBackup } from "~/lib/backup.server";
import { deskHealthAnswer, runHealth } from "~/lib/health.server";
import { aiDoor } from "~/lib/mcp/door";
import { clearTokenCache } from "~/lib/novels/repo.server";
import { addPerson, mailbox, resetDb, testEnv } from "./env";
import { serviceAccountKey } from "./google";
import { fakeNovels, githubStyleKey } from "./novels";
import { connectedEnv, fakeSite, SITE_ORIGIN } from "./site";

const certsOk = async () => Response.json({ keys: [{ kid: "k" }] });
const certsDown = async () => new Response("down", { status: 503 });

beforeEach(async () => {
  await resetDb();
  await addPerson("owner@test.invalid", { owner: true });
  // The backup check needs a fresh complete dump; each test below states when it should not have one.
  await runBackup(testEnv);
});

describe("health", () => {
  it("PLANT: a database error inside one check fails that check, and every other check still runs and reports", async () => {
    const key = await serviceAccountKey();
    const db = new Proxy(testEnv.DB, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "prepare") return typeof value === "function" ? value.bind(target) : value;
        return (sql: string) => {
          if (/google_keys_seen|google_tokens/.test(sql))
            throw new Error("D1_ERROR: internal error");
          return target.prepare(sql);
        };
      },
    });
    const box = mailbox();
    const { results } = await runHealth(
      { ...testEnv, DB: db, EMAIL: box.EMAIL, GOOGLE_SA_KEY: key.json },
      certsOk,
    );
    expect(results.find((r) => r.name === "google-service-account")).toMatchObject({
      ok: false,
      detail: expect.stringContaining("internal error"),
    });
    expect(results.find((r) => r.name === "config")?.ok).toBe(true);
    expect(box.sent.length).toBeGreaterThan(0);
  });

  it("sends nothing on a first run where every check passes", async () => {
    const box = mailbox();
    const { results, emailed } = await runHealth({ ...testEnv, EMAIL: box.EMAIL }, certsOk);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(emailed).toBe(false);
    expect(box.sent).toHaveLength(0);
  });

  it("sends one email on recovery", async () => {
    const box = mailbox();
    const env = { ...testEnv, EMAIL: box.EMAIL };
    await runHealth(env, certsDown);
    await runHealth(env, certsOk);
    expect(box.sent.map((m) => m.subject)).toEqual([
      "Carrel: 1 check failing",
      "Carrel: all checks pass",
    ]);
  });

  it("flags a database with no Owner", async () => {
    await resetDb();
    const box = mailbox();
    await runHealth({ ...testEnv, EMAIL: box.EMAIL }, certsOk);
    expect(box.sent).toHaveLength(1);
    expect(box.sent[0]!.text).toContain("FAIL owner");
  });

  it("flags a missing ACCESS_AUD and a placeholder alert address", async () => {
    const box = mailbox();
    await runHealth(
      { ...testEnv, ACCESS_AUD: "", ALERT_EMAIL: "alerts@example.com", EMAIL: box.EMAIL },
      certsOk,
    );
    expect(box.sent[0]!.text).toMatch(
      /FAIL config: Missing or placeholder: ACCESS_AUD, ALERT_EMAIL/,
    );
  });

  it("keeps the alert pending when the email fails, and sends it on the next run", async () => {
    const failing = mailbox(true);
    const first = await runHealth({ ...testEnv, EMAIL: failing.EMAIL }, certsDown);
    expect(first.emailed).toBe(false);

    const working = mailbox();
    const second = await runHealth({ ...testEnv, EMAIL: working.EMAIL }, certsDown);
    expect(second.emailed).toBe(true);
    expect(working.sent).toHaveLength(1);
  });
});

// Each site's key and its conformance to the site-api contract (design section 7, "Health":
// a changed schema hash sends one email).
describe("site health", () => {
  function through(site: ReturnType<typeof fakeSite>, drift = false) {
    return async (url: string, init?: RequestInit) => {
      if (!url.startsWith(SITE_ORIGIN)) return certsOk();
      const response = await site.fetch(url, init);
      if (!drift || !url.endsWith("/meta") || !response.ok) return response;
      const meta = (await response.json()) as Record<string, unknown>;
      return Response.json({ ...meta, schemaHash: "f".repeat(64), packageVersion: "0.2.0" });
    };
  }

  it("counts a site with no key as not connected, which is not a failure", async () => {
    const { results } = await runHealth({ ...testEnv, EMAIL: mailbox().EMAIL }, certsOk);
    expect(results.find((r) => r.name === "site-dustinedwards")).toEqual({
      name: "site-dustinedwards",
      ok: true,
      detail: "Not connected: No SITE_DUSTINEDWARDS_KEY set.",
    });
  });

  it("runs the probe post once a day, an hour after a failing one, and a failure stays in every report until the next", async () => {
    const site = fakeSite();
    let probes = 0;
    let refuse = true;
    const counted = async (url: string, init?: RequestInit) => {
      // A probe creates its post once: the write that sends no earlier version.
      if (
        init?.method === "PUT" &&
        /\/content\/carrel-conformance-[0-9a-f]{8}\/draft/.test(url) &&
        String(init.body).includes('"expectedVersion":null')
      ) {
        probes++;
        if (refuse) return Response.json({ error: "refused" }, { status: 422 });
      }
      return through(site)(url, init);
    };
    const env = { ...connectedEnv(), EMAIL: mailbox().EMAIL };
    const start = new Date("2026-11-21T00:00:00Z");
    const at = (minutes: number) => () => new Date(start.getTime() + minutes * 60_000);
    const report = async () => {
      const body = (await (
        await aiDoor(
          new Request("https://carrel-mcp.test/reports/conformance.json"),
          env,
          createExecutionContext(),
        )
      ).json()) as { sites: Record<string, { status: string; findings: { detail: string }[] }> };
      return body.sites[SITE_ORIGIN]!;
    };
    const check = (run: Awaited<ReturnType<typeof runHealth>>) =>
      run.results.find((r) => r.name === "site-dustinedwards")!;

    expect(check(await runHealth(env, counted, at(0))).ok).toBe(false);
    expect((await report()).findings[0]!.detail).toMatch(
      /probe post: created as a draft failed: create: 422/,
    );
    refuse = false;
    // Fifteen minutes later: no probe, and the failure still counts.
    expect(check(await runHealth(env, counted, at(15))).ok).toBe(false);
    expect(probes).toBe(1);
    expect((await report()).status).toBe("fail");
    // An hour later: a failing probe runs again, passes, and the report clears.
    expect(check(await runHealth(env, counted, at(60))).ok).toBe(true);
    expect(probes).toBe(2);
    expect(await report()).toEqual({ status: "pass", findings: [] });
    // A passing probe waits a day.
    await runHealth(env, counted, at(120));
    expect(probes).toBe(2);
    await runHealth(env, counted, at(60 + 24 * 60));
    expect(probes).toBe(3);
  });

  it("PLANT: flags a key too short to be the site's", async () => {
    const box = mailbox();
    await runHealth(
      { ...connectedEnv({ SITE_DUSTINEDWARDS_KEY: "short" }), EMAIL: box.EMAIL },
      certsOk,
    );
    expect(box.sent[0]!.text).toMatch(
      /FAIL site-dustinedwards: SITE_DUSTINEDWARDS_KEY is shorter than 32/,
    );
  });

  it("passes a conforming site, and its write probe changes nothing there", async () => {
    const site = fakeSite();
    const box = mailbox();
    const { results } = await runHealth({ ...connectedEnv(), EMAIL: box.EMAIL }, through(site));
    expect(results.find((r) => r.name === "site-dustinedwards")?.ok).toBe(true);
    expect(box.sent).toHaveLength(0);
    expect(site.adapter.store.size).toBe(0);
  });

  it("PLANT: a site that decides a mention it does not hold is flagged, by the mentions check", async () => {
    const site = fakeSite();
    site.adapter.mentions!.decide = async () => ({
      status: "approved",
      version: "m9",
      purged: null,
    });
    const box = mailbox();
    await runHealth({ ...connectedEnv(), EMAIL: box.EMAIL }, through(site));
    expect(box.sent[0]!.text).toMatch(
      /FAIL site-dustinedwards: dustinedwards\.info does not conform\. mention decide of an unknown id/,
    );
  });

  it("PLANT: a changed schema hash sends one email, and none while it stays changed", async () => {
    const site = fakeSite();
    const box = mailbox();
    const env = { ...connectedEnv(), EMAIL: box.EMAIL };
    await runHealth(env, through(site));
    await runHealth(env, through(site, true));
    await runHealth(env, through(site, true));
    expect(box.sent).toHaveLength(1);
    expect(box.sent[0]!.text).toMatch(
      /FAIL site-dustinedwards: dustinedwards\.info does not conform\. meta: answers with this contract's schema hash: schema hash ffffffffffff/,
    );
    // The drift is the site's finding, not Desk's: Desk's own /health does not list it as an alert.
    const { checks } = (await (await deskHealthAnswer(env)).json()) as {
      checks: Array<{ name: string; status: string }>;
    };
    expect(checks.find((c) => c.name === "alerts")?.status).toBe("pass");
  });

  /** A site on another contract: a drifted hash at the given package version. */
  function onVersion(site: ReturnType<typeof fakeSite>, packageVersion: string) {
    return async (url: string, init?: RequestInit) => {
      const response = await through(site)(url, init);
      if (!url.startsWith(SITE_ORIGIN) || !url.endsWith("/meta") || !response.ok) return response;
      const meta = (await response.json()) as Record<string, unknown>;
      return Response.json({ ...meta, schemaHash: "f".repeat(64), packageVersion });
    };
  }
  const [major, minor, patch] = PACKAGE_VERSION.split(".").map(Number) as [number, number, number];
  const newer = `${major}.${minor}.${patch + 1}`;
  const hours = (n: number) => () => new Date(Date.parse("2026-11-21T00:00:00Z") + n * 3_600_000);
  const siteCheck = (run: Awaited<ReturnType<typeof runHealth>>) =>
    run.results.find((r) => r.name === "site-dustinedwards")!;

  it("gives a site ahead of Carrel a day, then fails it, and a further release does not restart the day", async () => {
    const site = fakeSite();
    const box = mailbox();
    const env = { ...connectedEnv(), EMAIL: box.EMAIL };
    const first = siteCheck(await runHealth(env, onVersion(site, newer), hours(0)));
    expect(first.ok).toBe(true);
    expect(first.conformance?.status).toBe("pass");
    const later = `${major}.${minor + 1}.0`;
    expect(siteCheck(await runHealth(env, onVersion(site, later), hours(23))).ok).toBe(true);
    // The made-up clock trips other checks, so only the site's own line is read.
    const alerted = () => box.sent.some((m) => m.text.includes("FAIL site-dustinedwards"));
    expect(alerted()).toBe(false);
    expect(siteCheck(await runHealth(env, onVersion(site, later), hours(24))).ok).toBe(false);
    expect(alerted()).toBe(true);
  });

  it("starts a new day once the site has conformed again", async () => {
    const site = fakeSite();
    const env = { ...connectedEnv(), EMAIL: mailbox().EMAIL };
    await runHealth(env, onVersion(site, newer), hours(0));
    await runHealth(env, through(site), hours(1));
    expect(siteCheck(await runHealth(env, onVersion(site, newer), hours(30))).ok).toBe(true);
  });

  it.each([
    ["behind", "0.2.0"],
    ["on Carrel's own version", PACKAGE_VERSION],
    ["a major ahead", `${major + 1}.0.0`],
  ])("PLANT: a drifted site %s fails at once", async (_, version) => {
    const env = { ...connectedEnv(), EMAIL: mailbox().EMAIL };
    expect(siteCheck(await runHealth(env, onVersion(fakeSite(), version), hours(0))).ok).toBe(
      false,
    );
  });

  it("PLANT: a site ahead that fails another check fails at once", async () => {
    const site = fakeSite();
    site.adapter.mentions!.decide = async () => ({
      status: "approved",
      version: "m9",
      purged: null,
    });
    const env = { ...connectedEnv(), EMAIL: mailbox().EMAIL };
    expect(siteCheck(await runHealth(env, onVersion(site, newer), hours(0))).ok).toBe(false);
  });

  it("PLANT: the public report names a drifted site's failed check, and nothing the site said", async () => {
    const site = fakeSite();
    const env = { ...connectedEnv(), EMAIL: mailbox().EMAIL };
    const report = async () => {
      const response = await aiDoor(
        new Request("https://carrel-mcp.test/reports/conformance.json"),
        env,
        createExecutionContext(),
      );
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      return (await response.json()) as {
        check: string;
        sites: Record<string, { status: string; findings: { detail: string }[] }>;
      };
    };
    await runHealth(env, through(site));
    expect((await report()).sites[SITE_ORIGIN]).toEqual({ status: "pass", findings: [] });
    await runHealth(env, through(site, true));
    const body = await report();
    expect(body.check).toBe("carrel-conformance");
    expect(body.sites[SITE_ORIGIN]!.status).toBe("fail");
    expect(body.sites[SITE_ORIGIN]!.findings[0]!.detail).toMatch(
      new RegExp(`^${SITE_ORIGIN}/api/carrel/v1 meta`),
    );
    expect(JSON.stringify(body)).not.toContain("ffffffffffff");
  });

  it("PLANT: flags a site that holds a different key", async () => {
    const site = fakeSite();
    const box = mailbox();
    await runHealth(
      {
        ...connectedEnv({ SITE_DUSTINEDWARDS_KEY: "another-key-of-the-right-length-0123456789" }),
        EMAIL: box.EMAIL,
      },
      through(site),
    );
    expect(box.sent[0]!.text).toContain("FAIL site-dustinedwards");
  });
});

// The GitHub App for the writing repository (design section 5, "Health": the GitHub App token).
describe("novels health", () => {
  beforeEach(() => clearTokenCache());

  function through(gh: ReturnType<typeof fakeNovels>) {
    return async (url: string, init?: RequestInit) =>
      url.startsWith("https://api.github.com") ? gh.fetch(url, init) : certsOk();
  }

  it("counts an App not set up yet as not connected, which is not a failure", async () => {
    const { results } = await runHealth({ ...testEnv, EMAIL: mailbox().EMAIL }, certsOk);
    expect(results.find((r) => r.name === "writing")).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/^Not connected: /),
    });
  });

  it("PLANT: flags half a setup, an App id with no key", async () => {
    const box = mailbox();
    await runHealth({ ...testEnv, NOVELS_APP_ID: "123", EMAIL: box.EMAIL }, certsOk);
    expect(box.sent[0]!.text).toContain("FAIL writing: NOVELS_APP_PRIVATE_KEY is missing");
  });

  it("passes when the App gets a token for the repository", async () => {
    const key = await githubStyleKey();
    const { results } = await runHealth(
      {
        ...testEnv,
        NOVELS_APP_ID: "123",
        NOVELS_APP_PRIVATE_KEY: key.pkcs1Pem,
        EMAIL: mailbox().EMAIL,
      },
      through(fakeNovels()),
    );
    expect(results.find((r) => r.name === "writing")).toEqual({
      name: "writing",
      ok: true,
      detail: "The GitHub App can write to DrDustinEdwards/writing.",
    });
  });

  it("PLANT: flags an App GitHub will not answer for", async () => {
    const key = await githubStyleKey();
    const box = mailbox();
    const refused = async (url: string) =>
      url.startsWith("https://api.github.com") ? new Response("{}", { status: 404 }) : certsOk();
    await runHealth(
      { ...testEnv, NOVELS_APP_ID: "123", NOVELS_APP_PRIVATE_KEY: key.pkcs1Pem, EMAIL: box.EMAIL },
      refused,
    );
    expect(box.sent[0]!.text).toContain(
      "FAIL writing: The GitHub App could not reach DrDustinEdwards/writing: GitHub did not find the App's installation",
    );
  });
});
