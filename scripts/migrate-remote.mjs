// Applies every pending D1 migration to the live database, by hand (a drop or rename that the deploy refuses; see
// docs/auto-deploy.md). Read the D1 Time Travel bookmark first. The live id comes from CARREL_D1_DATABASE_ID, since it is
// not in git (cloudflare.config.ts), and devkit-db-migrate checks it is a UUID and asks for --remote-confirm before it
// touches a remote database.
import { spawnSync } from "node:child_process";

const id = process.env.CARREL_D1_DATABASE_ID ?? "";
if (!id) {
  console.error(
    "migrate-remote: set CARREL_D1_DATABASE_ID to the id of the D1 database named carrel.",
  );
  process.exit(1);
}
const result = spawnSync(
  "npx",
  ["--no-install", "devkit-db-migrate", id, "--cf", "--remote-confirm", "--dir", "drizzle"],
  { stdio: "inherit" },
);
process.exit(result.status ?? 1);
