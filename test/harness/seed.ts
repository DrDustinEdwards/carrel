// The world the screen harness shows: three people, a site with posts and media, two books, a shared
// Drive folder and a social queue, all made through the app's own functions against the test fakes.
// Test-only; nothing here is deployed and nothing reaches the network.

import { seedBooks } from "./seed-books";
import { seedCommunity } from "./seed-community";
import { seedDocs } from "./seed-docs";
import { seedDrafts } from "./seed-drafts";
import { seedPosts } from "./seed-posts";
import { setup } from "./seed-setup";

export { HARNESS_OWNER } from "./seed-fixtures";

export type World = { env: Env };
let ready: Promise<World> | null = null;

export function harness(base: Env): Promise<World> {
  ready ??= build(base);
  return ready;
}

async function build(base: Env): Promise<World> {
  const s0 = await setup(base);
  const s1 = { ...s0, ...(await seedPosts(s0)) };
  const s2 = { ...s1, ...(await seedCommunity(s1)) };
  const s3 = { ...s2, ...(await seedDrafts(s2)) };
  await seedBooks(s3);
  await seedDocs(s3);
  return { env: s3.env };
}
