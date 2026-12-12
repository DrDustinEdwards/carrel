// The CI deploy: check the ids, build, apply D1 migrations, then deploy.
//
// cloudflare.config.ts reads the live ids and the alert email from the environment (the real ones are not in git), so this
// script refuses to go on when any is missing or still a placeholder:
//
//   CARREL_D1_DATABASE_ID   id of the D1 database named `carrel`
//   CARREL_KV_OAUTH_ID      id of the KV namespace titled `carrel-desk-oauth` (bound as OAUTH_KV); its old title
//                           `carrel-oauth` is accepted too
//   CARREL_ALERT_EMAIL      the address health alerts go to
//   CARREL_MANUSCRIPTS_FOLDER_ID   optional: the Drive folder shared with the service account (the id in its URL)
//   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   read by cf and wrangler themselves
//
// Every step stops the run on a nonzero exit; the new code goes live only after the migrations are in. The build runs with
// CARREL_DEPLOY=1, which is what turns the two custom domains on in cloudflare.config.ts, and its output is read back to
// confirm the ids, the email and both domains made it in.
//
// --prepare runs every step but the last and stops before `cf deploy`: CI runs it as the pre-deploy guard of devkit's
// shared deploy workflow, which then deploys the build, verifies it live and rolls it back on a refusal.
//
// WRANGLER_ENTRY, CF_ENTRY, BUILD_ENTRY and CARREL_ROOT exist for scripts/check-deploy.mjs, which stands stubs in for the
// tools and the build. WRANGLER_ENTRY lists the account's D1 databases and KV namespaces (wrangler prints them as JSON).

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.CARREL_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");
const wrangler =
  process.env.WRANGLER_ENTRY ?? join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const cf = process.env.CF_ENTRY ?? join(root, "node_modules", "cf", "bin", "cf");
const build =
  process.env.BUILD_ENTRY ?? join(root, "node_modules", "@react-router", "dev", "bin.cjs");
const buildArgs = process.env.BUILD_ENTRY ? [] : ["build"];
const headers =
  process.env.HEADERS_ENTRY ??
  join(root, "node_modules", "@dustinedwards", "site-runtime", "bin", "site-runtime-headers.mjs");
const migrations =
  process.env.MIGRATIONS_ENTRY ??
  join(root, "node_modules", "@dustinedwards", "devkit", "bin", "migrations.mjs");
// Where the build writes the config it deployed from (Build Output v1).
const builtConfig = join(
  root,
  ".cloudflare",
  "output",
  "v1",
  "workers",
  "default",
  "worker.config.json",
);

const ZERO_D1 = "00000000-0000-4000-8000-000000000000";
const ZERO_KV = "00000000000000000000000000000000";
const D1_NAME = "carrel";
// The `<worker>-oauth` rule names it carrel-desk-oauth. Until Dustin renames it in place (same id), the old title
// counts too. Exactly one namespace may carry either title. REMOVAL CONDITION: drop "carrel-oauth" once renamed.
const KV_TITLES = ["carrel-desk-oauth", "carrel-oauth"];

/** @param {string} message @returns {never} */
function fail(message) {
  console.error(`deploy: ${message}`);
  process.exit(1);
}

/** @param {string} name */
function step(name) {
  console.log(`deploy: ${name}`);
}

/**
 * Runs a node script. Returns {status, stdout}; stdout is echoed unless quiet.
 * @param {string} entry @param {string[]} args @param {{ quiet?: boolean, env?: Record<string, string> }} [opts]
 */
function run(entry, args, opts = {}) {
  const quiet = opts.quiet ?? false;
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: root,
    env: { ...process.env, ...opts.env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) fail(`could not start ${entry}: ${result.error.message}`);
  if (!quiet) process.stdout.write(result.stdout ?? "");
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
}

/** @param {string} label @param {string} entry @param {string[]} args @param {{ quiet?: boolean, env?: Record<string, string> }} [opts] */
function must(label, entry, args, opts) {
  const result = run(entry, args, opts);
  if (result.status !== 0)
    fail(`${label} failed (exit ${result.status}). Stopping; nothing after it ran.`);
  return result;
}

// 1. The variables.
const d1Id = process.env.CARREL_D1_DATABASE_ID ?? "";
const kvId = process.env.CARREL_KV_OAUTH_ID ?? "";
const alertEmail = process.env.CARREL_ALERT_EMAIL ?? "";
const manuscriptsFolder = (process.env.CARREL_MANUSCRIPTS_FOLDER_ID ?? "").trim();
if (
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(d1Id) ||
  d1Id === ZERO_D1
) {
  fail("CARREL_D1_DATABASE_ID is missing, not a UUID, or the placeholder. Refusing to deploy.");
}
if (!/^[0-9a-f]{32}$/.test(kvId) || kvId === ZERO_KV) {
  fail(
    "CARREL_KV_OAUTH_ID is missing, not 32 hex characters, or the placeholder. Refusing to deploy.",
  );
}
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(alertEmail) || /@example\.com$/i.test(alertEmail)) {
  fail("CARREL_ALERT_EMAIL is missing or the placeholder. Refusing to deploy.");
}
if (manuscriptsFolder && !/^[A-Za-z0-9_-]{10,}$/.test(manuscriptsFolder)) {
  fail("CARREL_MANUSCRIPTS_FOLDER_ID is not a Drive folder id. Refusing to deploy.");
}

// 2. The ids must be the ones the names resolve to in this account.
step(`checking database "${D1_NAME}" and namespace "${KV_TITLES[0]}" against the account`);
const d1List = must("wrangler d1 list", wrangler, ["d1", "list", "--json"], { quiet: true });
/** @type {{ name: string, uuid: string }[]} */
let databases;
try {
  databases = JSON.parse(d1List.stdout);
} catch {
  fail("wrangler d1 list did not return JSON.");
}
const d1Match = databases.filter((d) => d.name === D1_NAME);
if (d1Match.length !== 1 || d1Match[0].uuid !== d1Id) {
  fail(
    `the D1 database named "${D1_NAME}" does not have the id in CARREL_D1_DATABASE_ID. Refusing to deploy.`,
  );
}
const kvList = must("wrangler kv namespace list", wrangler, ["kv", "namespace", "list"], {
  quiet: true,
});
/** @type {{ title: string, id: string }[]} */
let namespaces;
try {
  namespaces = JSON.parse(kvList.stdout);
} catch {
  fail("wrangler kv namespace list did not return JSON.");
}
const kvMatch = namespaces.filter((n) => KV_TITLES.includes(n.title));
if (kvMatch.length !== 1 || kvMatch[0].id !== kvId) {
  fail(
    `the one KV namespace titled "${KV_TITLES.join('" or "')}" does not have the id in CARREL_KV_OAUTH_ID. Refusing to deploy.`,
  );
}

// 3. Build, so a broken build stops the run before any migration is applied.
step("building");
// The static files' _headers, from Desk's registry entry (npm run headers), then the build that copies it.
must("the static headers", headers, [
  "--site",
  "carrel-desk",
  "--out",
  join(root, "public", "_headers"),
]);
must("the build", build, buildArgs, { env: { CARREL_DEPLOY: "1" } });
// The build's own config is what deploys: it must hold the real ids and both domains, and no placeholder.
if (!process.env.BUILD_ENTRY) {
  if (!existsSync(builtConfig)) fail("the build wrote no worker.config.json. Refusing to deploy.");
  const built = readFileSync(builtConfig, "utf8");
  for (const [label, want] of [
    ["the D1 id", d1Id],
    ["the KV id", kvId],
    ["the alert email", alertEmail],
    ["desk.dustinedwards.info", "desk.dustinedwards.info"],
    ["carrel-mcp.dustinedwards.info", "carrel-mcp.dustinedwards.info"],
  ]) {
    if (!built.includes(want)) fail(`the built config lacks ${label}. Refusing to deploy.`);
  }
  if (built.includes(ZERO_D1) || built.includes(ZERO_KV) || built.includes("example.com")) {
    fail("the built config still holds a placeholder. Refusing to deploy.");
  }
}

// 4. Migrations, through devkit's shared step (devkit-migrations --apply): pending migrations that only add
// are applied after the D1 Time Travel bookmark is read, and the database must then have none pending. A drop,
// rename, row delete or `-- contract:` migration is refused with the hand-run command. Any refusal or failure
// ends the run before the deploy.
step("applying the pending D1 migrations that only add");
must("the D1 migrations", migrations, ["drizzle", "--apply", "carrel", "--cf"]);

// 5. The new code goes live, unless the caller deploys it.
if (process.argv.includes("--prepare")) {
  console.log(
    "deploy: prepared. Migrations applied, none pending, build ready; the deploy is the caller's.",
  );
  process.exit(0);
}
step("deploying");
must("cf deploy", cf, ["deploy", "--prebuilt", "--mode", "production"]);
console.log("deploy: done. Migrations applied, none pending, Worker deployed.");
