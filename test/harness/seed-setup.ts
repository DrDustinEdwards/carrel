// The first half of the harness seed: the fakes, the one fetch that reaches them, the three people and the site project.

import { POST_FIELDS, SEARCH_FIELDS } from "@dustinedwards/site-api/frontmatter";
import { memoryAdapter } from "@dustinedwards/site-api/testing";
import { findViewer } from "~/lib/people.server";
import { clearTokenCache } from "~/lib/novels/repo.server";
import { fakeGoogle, serviceAccountKey } from "../google";
import { fakeNovels, githubStyleKey } from "../novels";
import { fakeFoxing, FOXING_KEY, FOXING_ORIGIN } from "../foxing";
import { fakeSite, kindedAdapter, SITE_KEY, SITE_ORIGIN } from "../site";
import {
  HARNESS_OWNER,
  HARNESS_EDITOR,
  HARNESS_READER,
  SITE_SLUG,
  migrate,
  NOT_FOUND,
} from "./seed-fixtures";

async function viewer(db: D1Database, env: Env, email: string) {
  const v = await findViewer(db, env, email);
  if (!v) throw new Error(`the harness has no ${email}`);
  return v;
}

export async function setup(base: Env) {
  const db = base.DB;
  await migrate(db);

  // The site renders all six search fields, so the editor shows every box.
  const adapter = kindedAdapter(memoryAdapter({ notFound: NOT_FOUND }));
  // It renders every post field too, so the editor shows the post fields box whole.
  adapter.content = { ...adapter.content, searchFields: SEARCH_FIELDS, postFields: POST_FIELDS };
  const [site, gh, saKey, appKey] = [
    fakeSite(adapter),
    fakeNovels(),
    await serviceAccountKey(),
    await githubStyleKey(),
  ];
  const google = fakeGoogle({
    publicJwk: saKey.publicJwk,
    files: [
      {
        id: "folderRoot1",
        name: "Manuscripts",
        mimeType: "application/vnd.google-apps.folder",
        parent: "root",
      },
      {
        id: "m1",
        name: "Field notes, the book: working draft",
        mimeType: "application/vnd.google-apps.document",
        parent: "folderRoot1",
        content: "The north plots and the first flood.",
        modifiedTime: "2026-09-28T14:02:00Z",
      },
      {
        id: "docPaluxy0002",
        name: "Paluxy Portal, chapters 1 to 4",
        mimeType: "application/vnd.google-apps.document",
        parent: "folderRoot1",
        content: "The truck quit a mile past the crossing.",
        modifiedTime: "2026-09-21T09:30:00Z",
      },
      {
        id: "m3",
        name: "Grant narrative, 2027 cycle",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        parent: "folderRoot1",
        content: "Aims and approach.",
        modifiedTime: "2026-08-30T17:45:00Z",
      },
      {
        id: "m4",
        name: "Reviewer response, round two",
        mimeType: "application/pdf",
        parent: "folderRoot1",
        content: "Dear reviewers.",
        modifiedTime: "2026-07-14T11:10:00Z",
      },
    ],
  });

  // The chapters Doc, to bring into a book file with a coauthor's suggestion and comment.
  const chapters = google.addDoc("docPaluxy0002", {
    title: "Paluxy Portal, chapters 1 to 4",
    paragraphs: [
      { heading: 1, segs: [{ t: "The crossing" }] },
      {
        segs: [
          { t: "The truck quit a mile past the crossing" },
          { t: ", and the river kept rising", ins: true, id: "suggest.rosa1" },
          { t: "." },
        ],
      },
      { segs: [{ t: "Nobody came that night." }] },
    ],
  });
  chapters.suggestions.push({
    suggestionId: "suggest.rosa1",
    status: "OPEN",
    by: "Rosa Park",
    posts: [],
  });
  chapters.comments.push({
    commentId: "c.1",
    status: "OPEN",
    quote: "Nobody came",
    by: "Rosa Park",
    // "The crossing\n" is 1 to 14 and the next paragraph, suggestion and newline included, 14 to 82.
    anchor: [82, 93],
    posts: [{ content: "Not even the sheriff?" }],
  });

  // One fetch for everything the app reaches: the fake site, the fake GitHub, the fake Google.
  const real = globalThis.fetch;
  const foxing = fakeFoxing();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new Request(input, init).url;
    if (url.startsWith(SITE_ORIGIN)) return site.fetch(input, init);
    if (url.startsWith(FOXING_ORIGIN)) return foxing.fetch(input, init);
    if (url.startsWith("https://api.github.com")) return gh.fetch(input, init);
    if (/^https:\/\/(oauth2|www|docs|searchconsole)\.googleapis\.com/.test(url))
      return google.fetch(input, init);
    return real(input, init);
  }) as typeof fetch;

  const env = {
    ...base,
    ADMIN_EMAIL: HARNESS_OWNER,
    SITE_DUSTINEDWARDS_KEY: SITE_KEY,
    SITE_FOXING_ORIGIN: FOXING_ORIGIN,
    SITE_FOXING_KEY: FOXING_KEY,
    NOVELS_APP_ID: "123",
    NOVELS_APP_PRIVATE_KEY: appKey.pkcs1Pem,
    GOOGLE_SA_KEY: saKey.json,
    GOOGLE_OAUTH_CLIENT_ID: "client-id",
    GOOGLE_OAUTH_CLIENT_SECRET: "client-secret",
    GOOGLE_TOKEN_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
    GOOGLE_MANUSCRIPTS_FOLDER_ID: "folderRoot1",
  } as Env;
  clearTokenCache();

  const person = async (email: string, name: string, owner = 0) =>
    (await db
      .prepare("INSERT INTO people (email, name, is_owner) VALUES (?, ?, ?) RETURNING id")
      .bind(email, name, owner)
      .first<{ id: number }>())!.id;
  const dustin = await person(HARNESS_OWNER, "Dustin Edwards", 1);
  const rosa = await person(HARNESS_EDITOR, "Rosa Park");
  const sam = await person(HARNESS_READER, "Sam Lee");
  // Migration 0002 already holds dustinedwards.info; a database wiped for a fresh seed does not.
  const siteId =
    (
      await db
        .prepare("SELECT id FROM projects WHERE site = 'dustinedwards'")
        .first<{ id: number }>()
    )?.id ??
    (await db
      .prepare("INSERT INTO projects (slug, name, site) VALUES (?, ?, ?) RETURNING id")
      .bind(SITE_SLUG, "dustinedwards.info", "dustinedwards")
      .first<{ id: number }>())!.id;
  const share = (project: number, personId: number, role: string) =>
    db
      .prepare("INSERT INTO project_members (project_id, person_id, role) VALUES (?, ?, ?)")
      .bind(project, personId, role)
      .run();
  await share(siteId, rosa, "editor");
  await share(siteId, sam, "reader");
  const owner = await viewer(db, env, HARNESS_OWNER);

  return {
    db,
    adapter,
    site,
    gh,
    saKey,
    appKey,
    google,
    chapters,
    real,
    env,
    person,
    dustin,
    rosa,
    siteId,
    share,
    owner,
  };
}

export type Seed = Awaited<ReturnType<typeof setup>>;
