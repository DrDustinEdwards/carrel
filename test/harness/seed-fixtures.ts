// What the harness seed shares: the people, the site and book names, the fixture markdown and the fake site's 404 report.

import { BASELINE } from "../fixtures/voice";

export const HARNESS_OWNER = "dustin@harness.invalid";
export const HARNESS_EDITOR = "rosa@harness.invalid";
export const HARNESS_READER = "sam@harness.invalid";

export const SITE_SLUG = "dustinedwards-info";
export const BOOK = "paluxy-portal";

// Colors for the picture files the fake site serves; the harness script answers these requests.
export const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

export const migrations = import.meta.glob("../../drizzle/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

export async function migrate(db: D1Database) {
  for (const path of Object.keys(migrations).sort()) {
    const statements = migrations[path]!.split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .split(/;\s*\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const statement of statements) await db.prepare(statement).run();
  }
}

/** A post as dustinedwards.info writes one, with the site's post fields (the excerpt and the authors, as JSON) where it has them. */
export function post(
  title: string,
  slug: string,
  description: string,
  date: string,
  tags: string[],
  body: string,
  draft = true,
  authors = ["Dustin Edwards"],
) {
  const fields = [
    ...(description ? [`excerpt: ${JSON.stringify(description)}`] : []),
    `authors: ${JSON.stringify(authors)}`,
  ];
  return [
    "---",
    `title: ${JSON.stringify(title)}`,
    `slug: ${slug}`,
    `description: ${JSON.stringify(description)}`,
    `date: ${date}`,
    `tags: [${tags.join(", ")}]`,
    `draft: ${draft}`,
    ...fields,
    "---",
    "",
    body,
    "",
  ].join("\n");
}

export const HEADER = (
  pov: string,
  date: string,
  place: string,
  present: string[],
  goal: string,
  conflict: string,
  outcome: string,
) =>
  `---\npov: ${pov}\ndate: ${date}\nlocation: ${place}\ncharacters: [${present.join(", ")}]\ngoal: ${goal}\nconflict: ${conflict}\noutcome: ${outcome}\n---\n\n`;

/** The writing-desk keys put at the top of a scene's header. */
export const planned = (scene: string, status: string, summary: string, target: number) =>
  scene.replace("---\n", `---\nstatus: ${status}\nsummary: ${summary}\ntarget: ${target}\n`);

export const SCENE_ONE =
  HEADER(
    "Nell",
    "2024-04-12",
    "Harlan place",
    ["Nell", "Wade"],
    "get her truck towed",
    "the lock on the gate",
    "Wade lets her in",
  ) + BASELINE[0]!;
export const SCENE_TWO =
  HEADER(
    "Nell",
    "2024-04-12 19:00",
    "Harlan place",
    ["Nell", "Wade"],
    "learn why he bought the place",
    "he will not say",
    "she stays for supper",
  ) + BASELINE[1]!;
export const SCENE_THREE =
  HEADER(
    "Wade",
    "2024-04-13",
    "Low-water crossing",
    ["Wade"],
    "move the truck before the river rises",
    "the phone rang and he answered",
    "the truck is out",
  ) +
  "Suddenly the river was loud. Wade stood on the bank with the chain in his hands and the phone rang, the way it never did out past the ridge. He let it ring.\n\nHe hooked the chain and walked the truck backward, one slow yard at a time.\n";

/** The site's 404 report, for the 404s screen. */
export const NOT_FOUND = [
  {
    path: "/blog/old-spring-post",
    kind: "page" as const,
    hits: 14,
    referrers: [
      { host: "example.com", hits: 9 },
      { host: "", hits: 5 },
    ],
  },
  {
    path: "/research/protocols/old-method-v1",
    kind: "page" as const,
    hits: 3,
    referrers: [{ host: "", hits: 3 }],
  },
];

export function saved(result: { version: string }): string {
  return result.version;
}
