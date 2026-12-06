// A section of the harness seed: posts.

import { runMediaIntent } from "@dustinedwards/site-api/admin";
import { writeToSite } from "~/lib/content.server";
import { mediaSource } from "~/lib/media.server";
import { requireSiteProject } from "~/lib/projects.server";
import { SITE_SLUG, PNG, post, saved } from "./seed-fixtures";
import type { Seed } from "./seed-setup";

export async function seedPosts(s: Seed) {
  const { db, site, env, owner } = s;
  // Media, then posts (one uses a picture), then the index.
  const sitePr = await requireSiteProject(db, owner, SITE_SLUG, "publish");
  const media: string[] = [];
  const source = mediaSource(env, sitePr, owner);
  const uploaded: Array<{ id: string; version: string; name: string }> = [];
  for (const [name, alt] of [
    ["status-dashboard.png", "The status dashboard with three services reporting healthy"],
    ["survey-map.png", "A map of the survey plots, with the north half shaded"],
    // No alt is the decorative choice: site-api 0.19+ refuses an upload with neither.
    ["harlan-gate.png", ""],
    ["river-up.png", "The river at the low-water crossing, in flood"],
    ["field-notebook.png", "An open field notebook with a pressed leaf"],
    ["release-banner.png", ""],
  ] as const) {
    const out = await runMediaIntent(source, {
      intent: "upload",
      file: new File([PNG], name, { type: "image/png" }),
      ...(alt ? { alt } : { decorative: "yes" }),
    });
    const id = out.ok ? out.outcomes?.[0]?.id : undefined;
    if (id) {
      const item = await source.client.media.get(id);
      media.push(item.url);
      uploaded.push({ id, version: item.version ?? "", name });
    }
  }
  // Tags on two files and one in the trash, so the library, the tag filter and the Trash view all have something to show.
  for (const [name, tags] of [
    ["status-dashboard.png", ["monitoring", "screenshots"]],
    ["survey-map.png", ["survey", "diagrams"]],
  ] as const) {
    const file = uploaded.find((u) => u.name === name);
    if (file) {
      const tagged = await runMediaIntent(source, {
        intent: "tags",
        ids: [file.id],
        versions: [file.version],
        tags: [...tags],
      });
      file.version = tagged.outcomes?.[0]?.version ?? file.version;
    }
  }
  const banner = uploaded.find((u) => u.name === "release-banner.png");
  if (banner)
    await runMediaIntent(source, { intent: "trash", ids: [banner.id], versions: [banner.version] });

  const posts: Array<{ slug: string; source: string; publish: boolean }> = [
    {
      slug: "alerts-wait",
      publish: true,
      source: post(
        "Why the monitor waits before it pages you",
        "alerts-wait",
        "A watcher that pages on the first failed check is a watcher you stop trusting.",
        "2026-09-18",
        ["monitoring", "alerts"],
        "Three failed checks in a row is a pattern; one is weather. The monitor waits for the pattern.\n\nThe cost of a false page is not the minute it takes to dismiss. It is the next real page you half ignore.",
      ),
    },
    {
      slug: "field-notes-spring",
      publish: true,
      source: post(
        "Field notes from the spring survey",
        "field-notes-spring",
        "What the first week of the survey found, and what it missed.",
        "2026-09-02",
        ["field-notes", "survey"],
        `The first week of the survey covered the north plots.\n\n:::figure{src="${media[1] ?? "/media/survey-map.png"}" alt="A map of the survey plots, with the north half shaded"}\n:::\n\nTwo plots flooded, so the counts there start a week late.`,
      ),
    },
    {
      slug: "autumn-release-notes",
      publish: true,
      source: post(
        "Notes on the autumn release",
        "autumn-release-notes",
        "What changed in September, and what did not.",
        "2026-09-25",
        ["release"],
        "The release is small on purpose. Most of the work was deleting things that no longer earned their place.",
        true,
        ["Dustin Edwards", "Rosa Park"],
      ),
    },
    {
      slug: "counting-what-the-build-skips",
      publish: false,
      source: post(
        "Counting what the build skips",
        "counting-what-the-build-skips",
        "",
        "2026-10-01",
        ["build"],
        "A build that skips silently is a build you cannot reason about.\n\nThis draft is about making the skipped count visible.",
      ),
    },
    {
      slug: "what-a-carrel-is-for",
      publish: false,
      source: post(
        "What a carrel is for",
        "what-a-carrel-is-for",
        "A quiet desk in a loud library, and the habit it builds.",
        "2026-10-02",
        ["writing"],
        "A carrel is a small enclosed desk at the edge of a library. People go there to finish things.",
      ),
    },
  ];
  for (const p of posts) {
    const draft = await site.adapter.content.saveDraft(p.slug, {
      source: p.source,
      expectedVersion: null,
      changeId: `seed-${p.slug}`,
    });
    if (p.publish)
      await writeToSite(
        env,
        sitePr,
        owner,
        p.slug,
        { action: "publish", expectedVersion: draft.version },
        site.fetch,
      );
  }
  // One post in the Trash, so the posts list's Trash tab has something to show.
  const binned = await site.adapter.content.saveDraft("an-abandoned-outline", {
    source: post(
      "An outline that did not hold",
      "an-abandoned-outline",
      "Three headings and a paragraph, kept for a week.",
      "2026-09-12",
      ["drafts"],
      "A first pass at the release notes, before they were small.",
    ),
    expectedVersion: null,
    changeId: "seed-an-abandoned-outline",
  });
  await site.adapter.content.trash!(binned.id, {
    expectedVersion: binned.version,
    changeId: "seed-trash",
  });
  // One item of each other kind the real site reports, published, so the walk covers every kind.
  for (const [id, source] of [
    [
      "publication.10-1128-mra-00123-23",
      '---\ntitle: "Genome sequence of Gordonia phage Acorn15"\njournal: Microbiology Resource Announcements\nyear: 2023\n---\n',
    ],
    [
      "document.llms",
      "# dustinedwards.info\n\n> Writing, research and software by Dustin Edwards.\n",
    ],
    ["cv.appointments", "---\ntitle: Appointments\n---\n\n- Associate Professor of Biology\n"],
    ["dictionary.capsid", "---\ntitle: capsid\n---\nThe protein shell of a virus.\n"],
    [
      "roster.2017",
      "---\ntitle: 2017 cohort\nyear: 2017\nresearchers: [Megan Adams, Travis Miller]\n---\n",
    ],
    ["phage.acorn15", "---\ntitle: Acorn15\nhost: Gordonia terrae\ncluster: DJ\n---\n"],
    [
      "procedure.coi-primers",
      '---\ntitle: "COI primers: LCO1490 and HCO2198"\n---\n\nThe PCR protocol for COI barcoding.\n',
    ],
  ] as const) {
    const draft = await site.adapter.content.saveDraft(id, {
      source,
      expectedVersion: null,
      changeId: `seed-${id}`,
    });
    await site.adapter.content.publish(id, {
      expectedVersion: draft.version,
      changeId: `seed-pub-${id}`,
    });
  }
  const sched = await site.adapter.content.saveDraft("getting-started", {
    source: post(
      "Getting started",
      "getting-started",
      "The setup, the vocabulary and the first steps a reader needs.",
      "2026-10-09",
      ["guides", "primer"],
      "Before the details, a few words about what the tools do.",
    ),
    expectedVersion: null,
    changeId: "seed-primer",
  });
  await writeToSite(
    env,
    sitePr,
    owner,
    "getting-started",
    { action: "schedule", expectedVersion: saved(sched), publishAt: "2026-10-09T13:00:00.000Z" },
    site.fetch,
  );
  return { sitePr, source, banner, posts };
}
