// Proves scripts/deploy.mjs never puts code live after a failed step. A stub stands in for wrangler's account
// listings, for cf and for the build; each case runs the real script in a scratch project and asserts on the stub's
// call log and the exit code. One case reads the real cloudflare.config.ts with the deploy's environment.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const D1 = "11111111-2222-4333-8444-555555555555";
const KV = "0123456789abcdef0123456789abcdef";
const GOOD = {
  CARREL_D1_DATABASE_ID: D1,
  CARREL_KV_OAUTH_ID: KV,
  CARREL_ALERT_EMAIL: "owner@test.invalid",
  CARREL_MANUSCRIPTS_FOLDER_ID: "1AbCdEfGhIjKlMnOpQrStUvWxYz012345",
};

const wranglerStub = `
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.STUB_LOG, "wrangler " + args.join(" ") + "\\n");
const e = process.env;
if (args[0] === "d1" && args[1] === "list") {
  console.log(JSON.stringify([{ uuid: e.STUB_D1_ID, name: "carrel" }, { uuid: "x", name: "other" }]));
} else if (args[0] === "kv") {
  const kv = [{ id: e.STUB_KV_ID, title: e.STUB_KV_TITLE || "carrel-desk-oauth" }, { id: "y", title: "OAUTH_KV" }];
  if (e.STUB_KV_SECOND) kv.push({ id: e.STUB_KV_SECOND, title: "carrel-oauth" });
  console.log(JSON.stringify(kv));
}
`;
const cfStub = `
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.STUB_LOG, "cf " + args.join(" ") + "\\n");
if (args[0] === "deploy" && process.env.STUB_FAIL === "deploy") process.exit(1);
`;
// devkit-migrations --apply: it exits nonzero when it refuses a migration, an apply fails or one is still pending.
const migrationsStub = `
require("node:fs").appendFileSync(process.env.STUB_LOG, "migrations " + process.argv.slice(2).join(" ") + "\\n");
if (process.env.STUB_FAIL === "migrate") { console.error("refused 0009_drop.sql"); process.exit(1); }
`;
const buildStub = `
require("node:fs").appendFileSync(process.env.STUB_LOG, "build\\n");
if (process.env.STUB_FAIL === "build") process.exit(1);
`;

const headersStub = `
require("node:fs").appendFileSync(process.env.STUB_LOG, "headers\\n");
`;

const dir = mkdtempSync(join(tmpdir(), "carrel-deploy-"));
writeFileSync(join(dir, "wrangler-stub.cjs"), wranglerStub);
writeFileSync(join(dir, "cf-stub.cjs"), cfStub);
writeFileSync(join(dir, "build-stub.cjs"), buildStub);
writeFileSync(join(dir, "headers-stub.cjs"), headersStub);
writeFileSync(join(dir, "migrations-stub.cjs"), migrationsStub);

/**
 * Runs deploy.mjs in a fresh scratch project. Returns the exit code and the calls made.
 * @param {Record<string, string>} env @param {{ args?: string[] }} [opts]
 */
function attempt(env, { args = [] } = {}) {
  const proj = mkdtempSync(join(dir, "proj-"));
  const log = join(proj, "calls.log");
  const result = spawnSync(process.execPath, [join(repo, "scripts", "deploy.mjs"), ...args], {
    env: {
      PATH: process.env.PATH,
      CARREL_ROOT: proj,
      WRANGLER_ENTRY: join(dir, "wrangler-stub.cjs"),
      CF_ENTRY: join(dir, "cf-stub.cjs"),
      BUILD_ENTRY: join(dir, "build-stub.cjs"),
      HEADERS_ENTRY: join(dir, "headers-stub.cjs"),
      MIGRATIONS_ENTRY: join(dir, "migrations-stub.cjs"),
      STUB_LOG: log,
      STUB_D1_ID: D1,
      STUB_KV_ID: KV,
      ...env,
    },
    encoding: "utf8",
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
  return {
    code: result.status,
    calls,
    stderr: result.stderr,
  };
}

/** @type {string[]} */
const failures = [];
/** @param {string} name @param {boolean} ok @param {string} detail */
function expect(name, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) failures.push(`${name}: ${detail}`);
}
/** @typedef {{ calls: string[] }} Run */
/** @param {Run} r */
const deployed = (r) => r.calls.some((c) => c.startsWith("cf deploy"));
/** @param {Run} r @param {string} prefix */
const idx = (r, prefix) => r.calls.findIndex((c) => c.startsWith(prefix));

{
  const r = attempt(GOOD);
  const m = idx(r, "migrations drizzle --apply carrel --cf");
  const d = idx(r, "cf deploy --prebuilt --mode production");
  expect("success: exits 0", r.code === 0, `exit ${r.code}: ${r.stderr}`);
  expect("success: migrations apply runs, then deploy", m >= 0 && d > m, JSON.stringify(r.calls));
  expect(
    "success: build runs before migrations",
    idx(r, "build") >= 0 && idx(r, "build") < m,
    JSON.stringify(r.calls),
  );
}
{
  // CI's pre-deploy guard: every step, then stop. devkit's workflow deploys the build it leaves.
  const r = attempt(GOOD, { args: ["--prepare"] });
  const m = idx(r, "migrations drizzle --apply carrel --cf");
  expect(
    "--prepare: exits 0 after the migrations, and never deploys",
    r.code === 0 && m >= 0 && !deployed(r),
    `exit ${r.code} ${JSON.stringify(r.calls)}`,
  );
  expect(
    "--prepare: builds and applies migrations first",
    idx(r, "build") >= 0 && idx(r, "migrations drizzle --apply carrel --cf") > idx(r, "build"),
    JSON.stringify(r.calls),
  );
}
{
  const r = attempt({ ...GOOD, STUB_FAIL: "migrate" });
  expect("refused or failed migration: exit is nonzero", r.code !== 0, `exit ${r.code}`);
  expect("refused or failed migration: deploy never runs", !deployed(r), JSON.stringify(r.calls));
}
{
  const r = attempt({ ...GOOD, STUB_FAIL: "build" });
  expect(
    "failed build: no migration applied, no deploy",
    r.code !== 0 && !deployed(r) && idx(r, "migrations ") < 0,
    JSON.stringify(r.calls),
  );
}
{
  const r = attempt({ ...GOOD, STUB_FAIL: "deploy" });
  expect("failed deploy: exit is nonzero", r.code !== 0, `exit ${r.code}`);
}
/** @type {[string, Record<string, string>][]} */
const refusals = [
  ["no variables", {}],
  ["placeholder D1 id", { ...GOOD, CARREL_D1_DATABASE_ID: "00000000-0000-0000-0000-000000000000" }],
  ["placeholder KV id", { ...GOOD, CARREL_KV_OAUTH_ID: "00000000000000000000000000000000" }],
  ["placeholder email", { ...GOOD, CARREL_ALERT_EMAIL: "alerts@example.com" }],
  ["folder id that is not an id", { ...GOOD, CARREL_MANUSCRIPTS_FOLDER_ID: "not an id!" }],
];
for (const [label, env] of refusals) {
  const r = attempt(env);
  expect(
    `${label}: refuses before any call`,
    r.code !== 0 && r.calls.length === 0,
    `exit ${r.code} ${JSON.stringify(r.calls)}`,
  );
}
{
  const r = attempt({ ...GOOD, STUB_D1_ID: "99999999-2222-4333-8444-555555555555" });
  expect(
    "D1 id that is not the one named carrel: refuses, no migration, no deploy",
    r.code !== 0 && idx(r, "migrations ") < 0 && !deployed(r),
    JSON.stringify(r.calls),
  );
}
{
  const r = attempt({ ...GOOD, STUB_KV_ID: "ffffffffffffffffffffffffffffffff" });
  expect(
    "KV id that is not the one titled carrel-desk-oauth: refuses, no deploy",
    r.code !== 0 && !deployed(r),
    JSON.stringify(r.calls),
  );
}
{
  const r = attempt({ ...GOOD, STUB_KV_TITLE: "carrel-oauth" });
  expect(
    "the namespace still under its old title carrel-oauth: deploys",
    r.code === 0 && deployed(r),
    `exit ${r.code} ${JSON.stringify(r.calls)}`,
  );
}
{
  const r = attempt({ ...GOOD, STUB_KV_SECOND: "ffffffffffffffffffffffffffffffff" });
  expect(
    "both titles present: refuses, no deploy",
    r.code !== 0 && !deployed(r),
    JSON.stringify(r.calls),
  );
}
{
  // What the build bakes in: the config read with the deploy's environment, then without it.
  const probe = `const c = (await import("./cloudflare.config.ts")).default.worker; console.log(JSON.stringify({ domains: c.domains, d1: c.env.DB.id, kv: c.env.OAUTH_KV.id, mail: c.env.ALERT_EMAIL.value, folder: c.env.GOOGLE_MANUSCRIPTS_FOLDER_ID.value, crons: c.triggers.map((t) => t.schedule), backups: c.env.BACKUPS.name }))`;
  /** @param {Record<string, string>} env */
  const read = (env) => {
    const out = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", probe],
      { cwd: repo, env: { PATH: process.env.PATH, ...env }, encoding: "utf8" },
    );
    return out.status === 0 ? JSON.parse(out.stdout) : { error: out.stderr };
  };
  const live = read({ ...GOOD, CARREL_DEPLOY: "1" });
  expect(
    "the deploy's config has the real ids, email, folder, both domains, the BACKUPS bucket and the nightly cron",
    live.d1 === D1 &&
      live.kv === KV &&
      live.mail === "owner@test.invalid" &&
      live.folder === GOOD.CARREL_MANUSCRIPTS_FOLDER_ID &&
      live.domains?.join() === "desk.dustinedwards.info,carrel-mcp.dustinedwards.info" &&
      live.backups === "carrel-backups" &&
      live.crons?.includes("17 3 * * *"),
    JSON.stringify(live),
  );
  const local = read({});
  expect(
    "a local build has placeholders and no custom domain",
    local.d1 === "00000000-0000-0000-0000-000000000000" && local.domains?.length === 0,
    JSON.stringify(local),
  );
}

if (failures.length) {
  console.error(`check:deploy: ${failures.length} failed.\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("check:deploy: every case behaved.");
