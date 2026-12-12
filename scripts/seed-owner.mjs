// Creates the one Owner row, so the Owner's email never sits in this public repository.
//
//   npm run seed:owner -- you@example.com "Your Name" --remote
//
// Without --remote it writes the local development database. The SQL goes through a temporary
// file, not --command: on Windows, spawnSync with a shell joins argv unquoted, and a SQL string
// with spaces becomes a program name.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const [email, name = ""] = args.filter((a) => a !== "--remote");

if (!email || !/^[^\s@']+@[^\s@']+\.[^\s@']+$/.test(email)) {
  console.error('usage: npm run seed:owner -- <email> ["Name"] [--remote]');
  process.exit(1);
}

/** @param {string} s */
const quote = (s) => `'${s.replaceAll("'", "''")}'`;
const sql =
  `INSERT INTO people (email, name, is_owner) VALUES (${quote(email)}, ${quote(name)}, 1)\n` +
  `ON CONFLICT (email) DO UPDATE SET is_owner = 1, disabled_at = NULL;\n`;

const dir = mkdtempSync(join(tmpdir(), "carrel-seed-"));
const file = join(dir, "seed-owner.sql");
writeFileSync(file, sql);
try {
  // cf names a database by id: the live one is in CARREL_D1_DATABASE_ID, the local one is the config's placeholder.
  const id = remote
    ? (process.env.CARREL_D1_DATABASE_ID ?? "")
    : "00000000-0000-0000-0000-000000000000";
  if (!id) {
    console.error("seed-owner: --remote needs CARREL_D1_DATABASE_ID.");
    process.exit(1);
  }
  const result = spawnSync(
    "npx",
    ["--no-install", "cf", "d1", "raw", id, ...(remote ? [] : ["--local"]), "--sql", sql],
    { stdio: "inherit" },
  );
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
