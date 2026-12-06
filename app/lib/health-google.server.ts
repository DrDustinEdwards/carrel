// The Google checks of Carrel's health run (health.server.ts): the service account key, the Search Console properties and
// Dustin's drive.file grant. Each fails its own check and never the whole run.

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { errorMessage } from "@dustinedwards/site-runtime/log";

import { googleKeysSeen, googleTokens } from "~/db/schema";
import { oauthConnection, userAccessToken } from "~/lib/google/oauth.server";
import { searchConsoleAccess } from "~/lib/google/search-console.server";
import {
  GoogleNotConnected,
  saAccessToken,
  saConnection,
} from "~/lib/google/service-account.server";
import type { CheckResult, Fetch } from "~/lib/health.server";
import { asFetch } from "~/lib/health.server";

/** Google recommends rotating service account keys at least every 90 days. */
const KEY_MAX_AGE_DAYS = 90;

/**
 * The service account key: absent is "not connected" (its stage's setup is Dustin's), a key Google
 * refuses (deleted, disabled, expired) fails, and so does one older than KEY_MAX_AGE_DAYS. A key file
 * carries no creation date, so age counts from the first time this check saw the key.
 */
export async function checkServiceAccount(
  env: Env,
  fetcher: Fetch,
  now: Date,
): Promise<CheckResult> {
  const connection = saConnection(env);
  if (connection.state === "not-connected")
    return {
      name: "google-service-account",
      ok: true,
      detail: `Not connected: ${connection.detail}`,
    };
  if (connection.state === "misconfigured")
    return { name: "google-service-account", ok: false, detail: connection.detail };
  const { key } = connection;
  const d = drizzle(env.DB);
  // A database error is this check's failure, not the whole run's: one rejection here would stop every check, the
  // report and the alert, which is when they are needed.
  let seen: { firstSeenAt: string } | undefined;
  try {
    await d
      .insert(googleKeysSeen)
      .values({
        privateKeyId: key.privateKeyId,
        clientEmail: key.clientEmail,
        firstSeenAt: now.toISOString(),
      })
      .onConflictDoNothing();
    seen = await d
      .select({ firstSeenAt: googleKeysSeen.firstSeenAt })
      .from(googleKeysSeen)
      .where(eq(googleKeysSeen.privateKeyId, key.privateKeyId))
      .get();
  } catch (error) {
    return { name: "google-service-account", ok: false, detail: errorMessage(error) };
  }
  const days = Math.floor((now.getTime() - Date.parse(seen!.firstSeenAt)) / 86_400_000);
  const id = key.privateKeyId.slice(0, 8);
  try {
    await saAccessToken(key, asFetch(fetcher));
  } catch (error) {
    return {
      name: "google-service-account",
      ok: false,
      detail: `Key ${id} (${key.clientEmail}) no longer works: ${errorMessage(error)} Create a new key and set GOOGLE_SA_KEY.`,
    };
  }
  if (days > KEY_MAX_AGE_DAYS) {
    return {
      name: "google-service-account",
      ok: false,
      detail: `Key ${id} is ${days} days old, past ${KEY_MAX_AGE_DAYS}. Create a new key, set GOOGLE_SA_KEY, then delete the old one in Google Cloud.`,
    };
  }
  return {
    name: "google-service-account",
    ok: true,
    detail: `Key ${id} (${key.clientEmail}) works; ${days} days old.`,
  };
}

/**
 * Each connected site's Search Console property must be shared with the service account, a setup step that is
 * Dustin's. One that is not fails here, so it is emailed once when it starts and once when it is fixed, while the
 * refresh skips it in silence rather than logging the same refusal every quarter hour.
 */
export async function checkSearchConsole(env: Env, fetcher: Fetch): Promise<CheckResult> {
  const name = "google-search-console";
  try {
    const { email, sites } = await searchConsoleAccess(env, fetcher as typeof fetch);
    const unshared = sites.filter((s) => !s.shared).map((s) => s.property);
    // The step is Search Console Help's "Managing owners, users, and permissions" (support.google.com/webmasters/answer/7687615).
    return unshared.length === 0
      ? { name, ok: true, detail: `${sites.length} shared.` }
      : {
          name,
          ok: false,
          detail: `Not shared with ${email}: ${unshared.join(", ")}. In Search Console: Settings, Users and permissions, Full.`,
        };
  } catch (error) {
    // Not connected is the service account's own setup, which google-service-account reports.
    return { name, ok: error instanceof GoogleNotConnected, detail: errorMessage(error) };
  }
}

/** Dustin's drive.file grant, if he has connected it: Google must still refresh it. */
export async function checkDriveFile(env: Env, fetcher: Fetch): Promise<CheckResult> {
  const connection = await oauthConnection(env);
  if (connection.state === "not-configured")
    return { name: "google-drive-file", ok: true, detail: `Not connected: ${connection.detail}` };
  if (connection.state === "misconfigured")
    return { name: "google-drive-file", ok: false, detail: connection.detail };
  let grants: { personId: number }[];
  try {
    grants = await drizzle(env.DB)
      .select({ personId: googleTokens.personId })
      .from(googleTokens)
      .all();
  } catch (error) {
    return { name: "google-drive-file", ok: false, detail: errorMessage(error) };
  }
  if (grants.length === 0)
    return {
      name: "google-drive-file",
      ok: true,
      detail: "Not connected: no one has connected Google for Send to Docs yet.",
    };
  try {
    for (const g of grants) {
      await userAccessToken(env, g.personId, asFetch(fetcher));
    }
    return { name: "google-drive-file", ok: true, detail: "The drive.file grant refreshes." };
  } catch (error) {
    return { name: "google-drive-file", ok: false, detail: errorMessage(error) };
  }
}
