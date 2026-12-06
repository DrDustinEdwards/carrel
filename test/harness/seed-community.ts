// A section of the harness seed: community.

import { nearestPassages, profileOf } from "@dustinedwards/site-runtime/prose";
import { writeToSite } from "~/lib/content.server";
import { refreshIndex } from "~/lib/index.server";
import { BASELINE } from "../fixtures/voice";
import {} from "./seed-fixtures";
import type { Seed } from "./seed-setup";
import type { seedPosts } from "./seed-posts";

export async function seedCommunity(s: Seed & Awaited<ReturnType<typeof seedPosts>>) {
  const { db, site, env, dustin, siteId, owner, sitePr } = s;
  // The webmention queue: a mix of states, with fake senders on the reserved .example domains. Two are
  // past the site's retention windows, so the Retention panel has something to offer to sweep.
  const day = 24 * 60 * 60 * 1000;
  const ago = (days: number) => new Date(Date.parse("2026-10-06T12:00:00Z") - days * day);
  for (const m of [
    {
      sourceUrl: "https://fieldnotes.example/2026/10/waiting-to-page",
      targetId: "alerts-wait",
      authorName: "Rosa Okafor",
      authorUrl: "https://fieldnotes.example",
      excerpt:
        "A clear account of why a page should wait before it wakes anyone, and what the wait costs.",
      receivedAt: ago(1),
    },
    {
      sourceUrl: "https://reading-group.example/notes/week-14",
      targetId: "how-the-index-refreshes",
      authorName: "Tomas Brandt",
      authorUrl: null,
      excerpt:
        "We read this in the group: the refresh order is the part that finally made the cron make sense.",
      receivedAt: ago(2),
    },
    {
      sourceUrl: "https://slowweb.example/links",
      targetId: "alerts-wait",
      authorName: null,
      excerpt:
        "Links from this week: the monitoring piece, a long read on survey methods, a short one on fonts.",
      receivedAt: ago(3),
    },
    {
      sourceUrl: "https://quiet-desk.example/carrels",
      targetId: "what-a-carrel-is-for",
      authorName: "Mina Hale",
      authorUrl: "https://quiet-desk.example",
      excerpt: "Agreeing with the part about the habit a small desk builds.",
      status: "approved" as const,
      receivedAt: ago(9),
    },
    {
      sourceUrl: "https://seo-links.example/best-casino",
      targetId: "alerts-wait",
      authorName: "Top Picks Daily",
      excerpt: null,
      status: "rejected" as const,
      receivedAt: ago(20),
    },
    {
      sourceUrl: "https://seo-links.example/older",
      targetId: "how-the-index-refreshes",
      authorName: "Top Picks Daily",
      excerpt: null,
      status: "rejected" as const,
      receivedAt: ago(120),
    },
    {
      sourceUrl: "https://gone.example/post-that-vanished",
      targetId: "alerts-wait",
      authorName: null,
      excerpt: null,
      status: "failed" as const,
      failureReason: "source-unreachable",
      receivedAt: ago(4),
    },
    {
      sourceUrl: "https://gone.example/a-second-vanished-post",
      targetId: "how-the-index-refreshes",
      authorName: null,
      excerpt: null,
      status: "failed" as const,
      failureReason: "no-link-to-target",
      receivedAt: ago(45),
    },
    {
      sourceUrl: "https://newsletter.example/issue-31",
      targetId: "what-a-carrel-is-for",
      status: "unverified" as const,
      receivedAt: ago(0),
    },
  ]) {
    site.adapter.receiveMention({ authorUrl: null, ...m });
  }
  // The Voice page: a pack measured from passages in one plain register (the voice fixtures stand in for
  // the published posts), a guide, and two words cut from AI drafts of three posts each.
  const profile = profileOf(BASELINE);
  await db
    .prepare(
      "INSERT INTO voice_packs (project_id, guide, phrases, allow, profile, excerpts, posts, built_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      sitePr.id,
      "Written for other lab people and curious readers. First person, plain, short paragraphs. Open on the thing that happened, not on why it matters.",
      JSON.stringify(["game-changer", "in conclusion"]),
      JSON.stringify(["journey"]),
      JSON.stringify(profile),
      JSON.stringify(profile ? nearestPassages(profile, BASELINE, 3) : []),
      BASELINE.length,
      "2026-10-24T09:00:00Z",
    )
    .run();
  // Legal pages: two shared sections, and a privacy page that carries one with the Draft banner on. The
  // terms page is left out, so the Legal tab shows both a page that is set up and one that is not.
  for (const [key, title, body] of [
    [
      "hosting",
      "Hosting",
      "{{site_name}} runs on Cloudflare. Questions about this page go to {{contact}}.",
    ],
    [
      "analytics",
      "Analytics",
      "Cloudflare Web Analytics counts visits without tracking cookies. Nothing here is sold or shared for advertising.",
    ],
  ] as const) {
    await db
      .prepare("INSERT INTO legal_sections (key, title, body, updated_by) VALUES (?, ?, ?, ?)")
      .bind(key, title, body, dustin)
      .run();
  }
  const privacySource = [
    "---",
    "path: /privacy",
    'title: "Privacy"',
    "legal_type: privacy",
    'site_name: "dustinedwards.info"',
    'operator_name: "Dustin Edwards"',
    'contact: "/contact"',
    'banner: "Draft"',
    "---",
    "",
    "This page says what the site collects and why.",
    "",
    "<!-- shared:hosting -->",
    "",
  ].join("\n");
  // Written the way the editor writes it, so the shared section is expanded and the date stamped.
  const privacy = await writeToSite(
    env,
    sitePr,
    owner,
    "page.privacy",
    { action: "save", source: privacySource, expectedVersion: null },
    site.fetch,
  );
  if (!privacy.ok) throw new Error(privacy.message);
  await writeToSite(
    env,
    sitePr,
    owner,
    "page.privacy",
    { action: "publish", expectedVersion: privacy.version, source: privacySource },
    site.fetch,
  );
  await refreshIndex(env, { id: siteId, site: "dustinedwards" });

  return { day, ago };
}
