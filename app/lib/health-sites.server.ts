// What Carrel keeps about each site between health runs (health.server.ts): when its probe post last ran and what it found,
// and since when it has been ahead on site-api.

import { PACKAGE_VERSION, PREFIX, schemaHash } from "@dustinedwards/site-api";
import { errorMessage, logEvent } from "@dustinedwards/site-runtime/log";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { reports } from "~/db/schema";
import type { CheckResult, Fetch, SiteConformance } from "~/lib/health.server";
import { SITE_IDS, siteConnection, type SiteId } from "~/lib/sites.server";

/**
 * The probe post publishes, renames and deletes a post, and each purges the site's stored pages. Cloudflare rations purges
 * per account, shared by every site's Worker (Free: 5 a minute, bucket of 25), so each health run (every 15 minutes)
 * probes only the one site that is due: once a day, and an hour after a failing probe. A site's failures are kept
 * (reports, "probe-sites") and carried into every report until its next probe.
 */
const PROBE_REPORT = "probe-sites";
const PROBE_EVERY_MS = 24 * 60 * 60 * 1000;
const PROBE_RETRY_MS = 60 * 60 * 1000;
export const PROBE_STEP = "probe post:";
type ProbeRecord = { sites: Record<string, { at: string; findings: SiteConformance["findings"] }> };

/** The connected site whose probe is due and oldest (never probed first), or undefined. */
export function nextProbe(env: Env, last: ProbeRecord | null, now: Date) {
  let next: { id: SiteId; origin: string; at: number } | undefined;
  for (const id of SITE_IDS) {
    const connection = siteConnection(env, id);
    if (connection.state !== "connected") continue;
    const { origin } = connection;
    const record = last?.sites[origin];
    const at = record ? Date.parse(record.at) : 0;
    const wait = record?.findings.length ? PROBE_RETRY_MS : PROBE_EVERY_MS;
    if ((!record || now.getTime() - at >= wait) && (!next || at < next.at))
      next = { id, origin, at };
  }
  return next;
}

export async function lastProbe(env: Env): Promise<ProbeRecord | null> {
  try {
    const row = await drizzle(env.DB)
      .select()
      .from(reports)
      .where(eq(reports.name, PROBE_REPORT))
      .get();
    return row ? (JSON.parse(row.body) as ProbeRecord) : null;
  } catch {
    return null;
  }
}

/** The probed site's findings replace its record; every other site carries its last probe's. */
export async function settleProbe(
  env: Env,
  results: CheckResult[],
  last: ProbeRecord | null,
  probedOrigin: string | undefined,
  now: Date,
): Promise<CheckResult[]> {
  const sites: ProbeRecord["sites"] = { ...last?.sites };
  const fresh = results.find((r) => r.conformance && r.conformance.origin === probedOrigin);
  if (fresh?.conformance) {
    const at = now.toISOString();
    sites[fresh.conformance.origin] = {
      at,
      findings: fresh.conformance.findings.filter((f) => f.detail.includes(PROBE_STEP)),
    };
    const body = JSON.stringify({ sites } satisfies ProbeRecord);
    try {
      await drizzle(env.DB)
        .insert(reports)
        .values({ name: PROBE_REPORT, body, at })
        .onConflictDoUpdate({ target: reports.name, set: { body, at } });
    } catch (error) {
      logEvent("health.probe-record-failed", { error: errorMessage(error) }, { level: "error" });
    }
  }
  return results.map((r) => {
    if (!r.conformance || r === fresh) return r;
    const carried = sites[r.conformance.origin]?.findings ?? [];
    if (!carried.length) return r;
    return {
      ...r,
      ok: false,
      detail: `${r.detail}${r.ok ? ` ${carried.length} probe post step(s) failed at the last probe.` : ""}`,
      conformance: {
        origin: r.conformance.origin,
        status: "fail",
        findings: [...r.conformance.findings, ...carried],
      },
    };
  });
}

/**
 * A release that changes the contract reaches the sites and Carrel by separate update pull requests, so a site can run a newer
 * site-api than Carrel for some hours. Such a site, failing nothing but the schema hash, is not a failure for a day from when it
 * was first seen ahead (reports, "site-ahead"). A site behind Carrel, a different hash at Carrel's own version, a new major
 * (which waits for Dustin) and any other failed check still fail at once.
 */
const AHEAD_REPORT = "site-ahead";
const AHEAD_GRACE_MS = 24 * 60 * 60 * 1000;
const META_CHECK = "meta: answers with this contract's schema hash";
type AheadRecord = { sites: Record<string, string> };

function newerSameMajor(theirs: string, ours: string): boolean {
  const [major, minor = 0, patch = 0] = theirs.split(".").map(Number);
  const [ourMajor, ourMinor = 0, ourPatch = 0] = ours.split(".").map(Number);
  return major === ourMajor && (minor > ourMinor || (minor === ourMinor && patch > ourPatch));
}

/** The site's package version, when the schema hash is all it failed and its version is the newer one. */
export async function aheadVersion(
  failed: { name: string }[],
  { origin, key }: { origin: string; key: string },
  fetcher: Fetch,
) {
  if (failed.length !== 1 || failed[0]?.name !== META_CHECK) return undefined;
  try {
    const response = await fetcher(`${origin}${PREFIX}/meta`, {
      headers: { authorization: `Bearer ${key}` },
    });
    if (!response.ok) return undefined;
    const meta = (await response.json()) as { schemaHash?: unknown; packageVersion?: unknown };
    const { packageVersion } = meta;
    return typeof packageVersion === "string" &&
      meta.schemaHash !== (await schemaHash()) &&
      newerSameMajor(packageVersion, PACKAGE_VERSION)
      ? packageVersion
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Passes a site that has been ahead for less than a day. The first sighting is kept until the site conforms, so a further
 * release or a failed request does not restart the day, and a record that cannot be kept gives no grace.
 */
export async function settleAhead(
  env: Env,
  results: CheckResult[],
  now: Date,
): Promise<CheckResult[]> {
  const db = drizzle(env.DB);
  let since: AheadRecord["sites"];
  try {
    const row = await db.select().from(reports).where(eq(reports.name, AHEAD_REPORT)).get();
    since = row ? (JSON.parse(row.body) as AheadRecord).sites : {};
    const before = JSON.stringify(since);
    for (const r of results) {
      if (!r.conformance) continue;
      if (r.ahead) since[r.conformance.origin] ??= now.toISOString();
      else if (r.ok) delete since[r.conformance.origin];
    }
    if (JSON.stringify(since) !== before) {
      const body = JSON.stringify({ sites: since } satisfies AheadRecord);
      const at = now.toISOString();
      await db
        .insert(reports)
        .values({ name: AHEAD_REPORT, body, at })
        .onConflictDoUpdate({ target: reports.name, set: { body, at } });
    }
  } catch (error) {
    logEvent("health.ahead-record-failed", { error: errorMessage(error) }, { level: "error" });
    return results;
  }
  return results.map((r) => {
    if (!r.ahead || !r.conformance) return r;
    const { origin } = r.conformance;
    const first = since[origin]!;
    if (now.getTime() - Date.parse(first) >= AHEAD_GRACE_MS) return r;
    return {
      ...r,
      ok: true,
      detail: `${origin} is ahead on site-api ${r.ahead} (Carrel has ${PACKAGE_VERSION}) since ${first}; it fails after a day.`,
      conformance: { origin, status: "pass", findings: [] },
    };
  });
}
