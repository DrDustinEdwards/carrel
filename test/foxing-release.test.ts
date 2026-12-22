// Sending a book's chapters to Foxing: the link, the request Foxing gets, and a send that is safe to repeat.

import { beforeEach, describe, expect, it } from "vitest";

import { refreshBook } from "~/lib/books.server";
import {
  foxingChapter,
  releaseIdFrom,
  sendChapter,
  setFoxingRelease,
} from "~/lib/foxing-release.server";

import { sharedBook, testEnv } from "./env";
import { fakeFoxing, FOXING_KEY as KEY, FOXING_ORIGIN } from "./foxing";
import { fakeNovels } from "./novels";
import { bookAs, refusal } from "./site";

const SLUG = "test-book";
const env = (): Env => ({
  ...testEnv,
  SITE_FOXING_ORIGIN: FOXING_ORIGIN,
  SITE_FOXING_KEY: KEY,
});
const HEADER =
  "---\npov: Wade\ndate: 2024-04-12\nlocation: Harlan place\ncharacters: [Wade]\ngoal: g\nconflict: c\noutcome: o\n---\n\n";

async function book(files: Record<string, string>) {
  await sharedBook(SLUG);
  const gh = fakeNovels(
    Object.fromEntries(Object.entries(files).map(([path, text]) => [`${SLUG}/${path}`, text])),
  );
  const { project } = await bookAs(SLUG, "owner@test.invalid", "publish");
  await refreshBook(testEnv.DB, gh.repo, project);
  return project;
}

const SCENES = {
  "chapters/01-arrival/01-the-gate.md": `${HEADER}Wade opened the gate.\n`,
  "chapters/01-arrival/02-the-house.md": `${HEADER}The house was *dark*.\n`,
};
const TWO_SCENES = {
  "bible/characters/wade.md": "---\nname: Wade\n---\nRanch hand.\n",
  "bible/places/harlan-place.md": "---\nname: Harlan place\n---\n",
  ...SCENES,
};

beforeEach(() => sharedBook(SLUG));

describe("a book's Foxing link", () => {
  it("takes the id or the address of the book's page, and refuses anything else", async () => {
    expect(releaseIdFrom("https://foxing.app/write/bk_Ab12-xyz")).toBe("bk_Ab12-xyz");
    expect(releaseIdFrom(" bk_Ab12-xyz ")).toBe("bk_Ab12-xyz");
    expect(releaseIdFrom("https://foxing.app/write/")).toBeNull();
    expect(releaseIdFrom("two words")).toBeNull();
    const project = await book(TWO_SCENES);
    expect(await setFoxingRelease(testEnv.DB, project, "not an id")).toMatchObject({ ok: false });
    expect(await foxingChapter(testEnv.DB, project, "01-arrival")).toBeNull();
    expect(await setFoxingRelease(testEnv.DB, project, "bk_Ab12-xyz")).toEqual({ ok: true });
    expect(await foxingChapter(testEnv.DB, project, "01-arrival")).toMatchObject({ sentAt: null });
  });

  it("is the Owner's: an Editor can neither link the book nor send a chapter", async () => {
    await book(TWO_SCENES);
    const { project } = await bookAs(SLUG, "editor@test.invalid", "edit");
    const foxing = fakeFoxing();
    expect(await refusal(setFoxingRelease(testEnv.DB, project, "bk_Ab12-xyz"))).toBe(403);
    expect(await refusal(sendChapter(env(), project, "01-arrival", "draft", foxing.fetch))).toBe(
      403,
    );
    expect(foxing.requests).toEqual([]);
  });
});

describe("sending a chapter", () => {
  it("sends the scenes as one text with the key, then the same chapter again as a new version", async () => {
    const project = await book(TWO_SCENES);
    const foxing = fakeFoxing();
    expect(await sendChapter(env(), project, "01-arrival", "draft", foxing.fetch)).toMatchObject({
      ok: false,
      error: "Link the book to its Foxing book in Settings first.",
    });
    await setFoxingRelease(testEnv.DB, project, "bk_Ab12-xyz");

    expect(await sendChapter(env(), project, "01-arrival", "ready", foxing.fetch)).toEqual({
      ok: true,
      version: 1,
    });
    const [first] = foxing.requests;
    expect(first!.url.origin + first!.url.pathname).toBe(
      "https://foxing.test/api/carrel/v1/releases/bk_Ab12-xyz/chapters",
    );
    expect(first!.key).toBe(`Bearer ${KEY}`);
    expect(first!.body).toEqual({
      title: "Arrival",
      format: "markdown",
      content: "Wade opened the gate.\n\n***\n\nThe house was *dark*.",
      status: "ready",
    });
    expect(await foxingChapter(testEnv.DB, project, "01-arrival")).toMatchObject({
      version: 1,
      status: "ready",
      changed: false,
    });

    expect(await sendChapter(env(), project, "01-arrival", "ready", foxing.fetch)).toEqual({
      ok: true,
      version: 2,
    });
    expect(foxing.requests[1]!.body.chapterId).toBe("ch1");
  });

  it("says when the text changed here since it was sent, and keeps what was sent when the link changes", async () => {
    await sharedBook(SLUG);
    const gh = fakeNovels(
      Object.fromEntries(Object.entries(TWO_SCENES).map(([p, t]) => [`${SLUG}/${p}`, t])),
    );
    const { project } = await bookAs(SLUG, "owner@test.invalid", "publish");
    await refreshBook(testEnv.DB, gh.repo, project);
    await setFoxingRelease(testEnv.DB, project, "bk_Ab12-xyz");
    const foxing = fakeFoxing();
    await sendChapter(env(), project, "01-arrival", "draft", foxing.fetch);
    expect((await foxingChapter(testEnv.DB, project, "01-arrival"))!.changed).toBe(false);

    await testEnv.DB.prepare(
      "UPDATE book_files SET source = source || 'More.' WHERE path LIKE '%01-the-gate.md'",
    ).run();
    expect((await foxingChapter(testEnv.DB, project, "01-arrival"))!.changed).toBe(true);

    await setFoxingRelease(testEnv.DB, project, "bk_Other-999");
    expect(await foxingChapter(testEnv.DB, project, "01-arrival")).toMatchObject({ sentAt: null });
    await setFoxingRelease(testEnv.DB, project, "bk_Ab12-xyz");
    expect(await foxingChapter(testEnv.DB, project, "01-arrival")).toMatchObject({ version: 1 });
  });

  it("uses one change id for a send that got no answer and its repeat, so the chapter is added once", async () => {
    const project = await book(TWO_SCENES);
    await setFoxingRelease(testEnv.DB, project, "bk_Ab12-xyz");
    const foxing = fakeFoxing();
    foxing.failWith("network");
    expect(await sendChapter(env(), project, "01-arrival", "draft", foxing.fetch)).toMatchObject({
      ok: false,
    });
    foxing.failWith(null);
    expect(await sendChapter(env(), project, "01-arrival", "draft", foxing.fetch)).toEqual({
      ok: true,
      version: 1,
    });
    const ids = foxing.requests.map((r) => r.url.searchParams.get("changeId"));
    expect(ids[0]).toBe(ids[1]);
    expect(foxing.answers.size).toBe(1);
    // Too many requests can follow a write Foxing kept, so the id stays; a plain refusal drops it.
    foxing.failWith(429);
    await sendChapter(env(), project, "01-arrival", "ready", foxing.fetch);
    foxing.failWith(null);
    await sendChapter(env(), project, "01-arrival", "ready", foxing.fetch);
    expect(ids.length).toBe(2);
    const later = foxing.requests.slice(2).map((r) => r.url.searchParams.get("changeId"));
    expect(later[0]).toBe(later[1]);
    expect(later[0]).not.toBe(ids[0]);
  });

  it("waits while the chapter has an open flag", async () => {
    const project = await book(SCENES); // no bible, so the header's names are flagged
    await setFoxingRelease(testEnv.DB, project, "bk_Ab12-xyz");
    const foxing = fakeFoxing();
    expect(await sendChapter(env(), project, "01-arrival", "draft", foxing.fetch)).toMatchObject({
      ok: false,
      error: expect.stringContaining("open in this chapter"),
    });
    expect(foxing.requests).toEqual([]);
  });

  it("says what Foxing refused, and sends nothing without a connection or text", async () => {
    const project = await book(TWO_SCENES);
    await setFoxingRelease(testEnv.DB, project, "bk_Ab12-xyz");
    const foxing = fakeFoxing();
    foxing.failWith(422);
    expect(await sendChapter(env(), project, "01-arrival", "draft", foxing.fetch)).toEqual({
      ok: false,
      error: "Foxing refused: That picture is linked from another site.",
    });
    expect(await sendChapter(testEnv, project, "01-arrival", "draft", foxing.fetch)).toMatchObject({
      ok: false,
      error: expect.stringContaining("Foxing is not connected"),
    });
    expect(await sendChapter(env(), project, "09-nowhere", "draft", foxing.fetch)).toEqual({
      ok: false,
      error: "This chapter has no text yet.",
    });
    expect(foxing.requests).toHaveLength(1);
  });
});
