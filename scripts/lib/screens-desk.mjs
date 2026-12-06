// The screens of the desk: Home, writing, sites, media, mentions, people, books and each book's pages.

import {
  SITE,
  BOOK,
  searchFor,
  laterFirstRow,
  bringAllBack,
  tagPosts,
  selectMentions,
  pressUntilOpen,
  compareOutermost,
  press,
} from "./screen-steps.mjs";

/**
 * Every screen, as who sees it. `after` runs once the page is up (open a dialog, type), and `wait` is a
 * selector that must exist before the page counts as ready.
 * @typedef {import("playwright").Page} Page
 * @type {{ name: string; viewer: keyof typeof import("./screen-steps.mjs").VIEWERS; path: string; wait?: string; open?: string; skipFor?: string; after?: (page: Page) => Promise<void>; restore?: (page: Page) => Promise<void> }[]}
 */
export const DESK_SCREENS = [
  { name: "home", viewer: "owner", path: "/" },
  { name: "home-editor", viewer: "editor", path: "/" },
  { name: "home-later", viewer: "owner", path: "/", after: laterFirstRow, restore: bringAllBack },
  {
    name: "home-later-tab",
    viewer: "owner",
    path: "/",
    after: async (page) => {
      await laterFirstRow(page);
      await page.getByRole("link", { name: "Later", exact: true }).click();
      await page.getByRole("button", { name: "Bring back" }).first().waitFor();
    },
    restore: bringAllBack,
  },
  { name: "writing", viewer: "owner", path: "/writing" },
  { name: "writing-ai", viewer: "owner", path: "/writing?waiting=ai" },
  { name: "writing-editor", viewer: "editor", path: "/writing" },
  { name: "writing-peek", viewer: "owner", path: `/writing?inspect=${SITE}/alerts-wait` },
  {
    name: "writing-bulk-result",
    viewer: "owner",
    path: "/writing",
    after: async (page) => {
      await tagPosts(page, ["Counting what the build skips", "Getting started"]);
    },
  },
  { name: "books", viewer: "owner", path: "/books" },
  { name: "sites", viewer: "owner", path: "/sites" },
  { name: "site-settings", viewer: "owner", path: `/p/${SITE}/settings` },
  { name: "search", viewer: "owner", path: "/", after: (page) => searchFor(page, "alerts") },
  { name: "home-reader", viewer: "reader", path: "/" },
  { name: "site", viewer: "owner", path: `/p/${SITE}` },
  { name: "site-filtered", viewer: "owner", path: `/p/${SITE}?status=draft` },
  { name: "site-reader", viewer: "reader", path: `/p/${SITE}` },
  { name: "site-new", viewer: "editor", path: `/p/${SITE}/new` },
  { name: "flags", viewer: "owner", path: `/p/${SITE}/flags` },
  { name: "flags-reader", viewer: "reader", path: `/p/${SITE}/flags` },
  { name: "voice", viewer: "owner", path: `/p/${SITE}/voice` },
  { name: "voice-reader", viewer: "reader", path: `/p/${SITE}/voice` },
  { name: "site-not-found", viewer: "owner", path: `/p/${SITE}/not-found` },
  { name: "legal", viewer: "owner", path: `/p/${SITE}/legal` },
  { name: "legal-editor", viewer: "editor", path: `/p/${SITE}/legal` },
  {
    name: "legal-remove",
    viewer: "owner",
    path: `/p/${SITE}/legal`,
    after: async (page) => {
      await page.getByRole("button", { name: "Remove", exact: true }).first().click();
      await page.getByRole("alertdialog").waitFor();
    },
  },
  {
    name: "legal-page",
    viewer: "owner",
    path: `/p/${SITE}/e/page.privacy`,
    wait: ".cap-rich-editor-surface",
  },
  {
    name: "kind-roster",
    viewer: "owner",
    path: `/p/${SITE}/e/roster.2017`,
    wait: ".cap-rich-editor-surface",
  },
  { name: "site-kind", viewer: "owner", path: `/p/${SITE}?kind=phage` },
  { name: "media", viewer: "owner", path: `/p/${SITE}/media` },
  { name: "media-detail", viewer: "owner", path: `/p/${SITE}/media`, open: "media" },
  { name: "media-editor", viewer: "editor", path: `/p/${SITE}/media` },
  { name: "media-reader", viewer: "reader", path: `/p/${SITE}/media` },
  { name: "media-detail-editor", viewer: "editor", path: `/p/${SITE}/media`, open: "media" },
  {
    name: "media-upload",
    viewer: "owner",
    path: `/p/${SITE}/media?upload=1`,
    wait: ".cap-media-upload",
  },
  { name: "media-trash", viewer: "owner", path: `/p/${SITE}/media?view=trash` },
  { name: "media-trash-editor", viewer: "editor", path: `/p/${SITE}/media?view=trash` },
  { name: "media-tag", viewer: "owner", path: `/p/${SITE}/media?tag=monitoring` },
  { name: "mentions", viewer: "owner", path: `/p/${SITE}/mentions` },
  { name: "mentions-failed", viewer: "owner", path: `/p/${SITE}/mentions?view=failed` },
  { name: "mentions-all", viewer: "owner", path: `/p/${SITE}/mentions?view=all` },
  {
    name: "mentions-select",
    viewer: "owner",
    path: `/p/${SITE}/mentions`,
    after: (page) => selectMentions(page, 2),
  },
  {
    name: "mentions-delete",
    viewer: "owner",
    path: `/p/${SITE}/mentions?view=failed`,
    after: async (page) => {
      await selectMentions(page, 1);
      await press(page, "button", /^Delete$/, "alertdialog");
    },
  },
  {
    name: "mentions-sweep",
    viewer: "owner",
    path: `/p/${SITE}/mentions`,
    after: (page) => pressUntilOpen(page, /^Remove \d+ expired/, "alertdialog"),
  },
  {
    name: "mentions-editor",
    viewer: "editor",
    path: `/p/${SITE}/mentions`,
    skipFor:
      "the queue is the Owner's alone: this page answers 403, which test/mentions.test.ts asserts",
  },
  {
    name: "mentions-reader",
    viewer: "reader",
    path: `/p/${SITE}/mentions`,
    skipFor:
      "the queue is the Owner's alone: this page answers 403, which test/mentions.test.ts asserts",
  },
  { name: "people", viewer: "owner", path: "/people" },
  { name: "manuscripts", viewer: "owner", path: "/manuscripts" },
  { name: "manuscripts-search", viewer: "owner", path: "/manuscripts?q=paluxy" },
  { name: "docs-activity", viewer: "owner", path: "/manuscripts/activity" },
  { name: "social", viewer: "owner", path: "/social" },
  { name: "social-accounts", viewer: "owner", path: "/social?tab=accounts" },
  { name: "social-posts", viewer: "owner", path: "/social?tab=posts" },
  { name: "ai-engine", viewer: "owner", path: "/ai" },
  { name: "people-add", viewer: "owner", path: "/people?add=person", wait: "dialog[open]" },
  { name: "book-new", viewer: "owner", path: "/books/new" },
  { name: "book", viewer: "owner", path: `/b/${BOOK}` },
  { name: "book-editor", viewer: "editor", path: `/b/${BOOK}` },
  {
    name: "book-reader",
    viewer: "reader",
    path: `/b/${BOOK}`,
    skipFor: "reader has no role on the book",
  },
  { name: "book-empty", viewer: "owner", path: "/b/salt-roads" },
  { name: "chapter", viewer: "owner", path: `/b/${BOOK}/c/01-arrival` },
  { name: "book-outliner", viewer: "owner", path: `/b/${BOOK}/outliner` },
  { name: "book-outliner-filtered", viewer: "owner", path: `/b/${BOOK}/outliner?status=revised` },
  { name: "book-outliner-none", viewer: "owner", path: `/b/${BOOK}/outliner?status=final` },
  { name: "book-progress", viewer: "owner", path: `/b/${BOOK}/progress`, wait: ".cap-meter" },
  { name: "book-bible-notes", viewer: "owner", path: `/b/${BOOK}/bible` },
  { name: "book-settings", viewer: "owner", path: `/b/${BOOK}/settings` },
  {
    name: "book-settings-labels",
    viewer: "editor",
    path: `/b/${BOOK}/settings`,
    after: (page) => page.getByText("Edit the list").click(),
  },
  {
    name: "book-target",
    viewer: "owner",
    path: `/b/${BOOK}/progress`,
    wait: ".cap-meter",
    after: (page) => page.getByText("Your target").click(),
  },
  {
    name: "book-corkboard-menu",
    viewer: "owner",
    path: `/b/${BOOK}/corkboard`,
    wait: ".cap-sortable",
    after: (page) => page.getByText("Move to").first().click(),
  },
  { name: "book-corkboard", viewer: "owner", path: `/b/${BOOK}/corkboard`, wait: ".cap-sortable" },
  {
    name: "book-corkboard-lifted",
    viewer: "editor",
    path: `/b/${BOOK}/corkboard`,
    wait: ".cap-sortable",
    after: (page) => page.getByRole("button", { name: "Move Supper", exact: true }).press("Space"),
  },
  {
    name: "book-history",
    viewer: "owner",
    path: `/b/${BOOK}/h/chapters/01-arrival/01-the-gate.md`,
  },
  {
    name: "book-history-compare",
    viewer: "owner",
    path: `/b/${BOOK}/h/chapters/01-arrival/01-the-gate.md`,
    after: (page) => compareOutermost(page, ".cap-compare, .cap-patch"),
  },
  {
    name: "book-history-ai",
    viewer: "owner",
    path: `/b/${BOOK}/h/chapters/01-arrival/01-the-gate.md?compare=ai&ai=3`,
  },
  {
    name: "book-scene",
    viewer: "owner",
    path: `/b/${BOOK}/f/chapters/01-arrival/01-the-gate.md`,
    wait: ".cap-rich-editor-surface",
  },
  {
    name: "book-scene-flagged",
    viewer: "owner",
    path: `/b/${BOOK}/f/chapters/02-the-crossing/01-the-chain.md?tab=checks`,
    wait: ".cap-rich-editor-surface",
  },
  {
    name: "book-bible",
    viewer: "owner",
    path: `/b/${BOOK}/f/bible/characters/nell.md`,
    wait: ".cap-rich-editor-surface",
  },
  {
    name: "book-scene-editor",
    viewer: "editor",
    path: `/b/${BOOK}/f/chapters/01-arrival/01-the-gate.md`,
    wait: ".cap-rich-editor-surface",
  },
];
