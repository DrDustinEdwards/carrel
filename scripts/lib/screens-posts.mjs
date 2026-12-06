// The screens of a post and its history, and the bulk and one-off actions on a site's items.

import {
  SITE,
  REFRESH,
  BOOK,
  discardDraft,
  endOfText,
  tagPosts,
  selectPosts,
  openOldestSource,
  chooseByWord,
  compareOutermost,
  press,
} from "./screen-steps.mjs";

/**
 * Every screen, as who sees it. `after` runs once the page is up (open a dialog, type), and `wait` is a
 * selector that must exist before the page counts as ready.
 * @typedef {import("playwright").Page} Page
 * @type {{ name: string; viewer: keyof typeof import("./screen-steps.mjs").VIEWERS; path: string; wait?: string; open?: string; skipFor?: string; after?: (page: Page) => Promise<void>; restore?: (page: Page) => Promise<void> }[]}
 */
export const POST_SCREENS = [
  {
    name: "post-live",
    viewer: "owner",
    path: `/p/${SITE}/e/alerts-wait`,
    wait: ".cap-rich-editor-surface",
  },
  {
    name: "post-draft",
    viewer: "owner",
    path: `/p/${SITE}/e/counting-what-the-build-skips`,
    wait: ".cap-rich-editor-surface",
  },
  // The insert-chart dialog with data pasted: the type, the columns, the drafted finding and the chart check.
  {
    name: "post-chart-insert",
    viewer: "owner",
    path: `/p/${SITE}/e/counting-what-the-build-skips`,
    wait: ".cap-rich-editor-surface",
    after: async (page) => {
      await page.getByRole("button", { name: "Insert chart", exact: true }).click();
      await page
        .getByLabel("Data, as CSV")
        .fill("year,visits,readers\n2024,1204,300\n2025,1530,410\n2026,987,350");
      await page.getByText("The chart check flags").waitFor();
    },
  },
  {
    name: "post-working-copy",
    viewer: "owner",
    path: `/p/${SITE}/e/what-a-carrel-is-for`,
    wait: ".cap-rich-editor-surface",
  },
  // The site changed under unsaved text in Carrel: the merge view, each difference with its pick.
  {
    name: "post-merge",
    viewer: "owner",
    path: `/p/${SITE}/e/a-post-that-moved`,
    wait: ".cap-merge",
  },
  {
    name: "post-scheduled",
    viewer: "owner",
    path: `/p/${SITE}/e/getting-started`,
    wait: ".cap-rich-editor-surface",
  },
  {
    name: "post-editor-live",
    viewer: "editor",
    path: `/p/${SITE}/e/alerts-wait`,
    wait: ".cap-rich-editor-surface",
  },
  {
    name: "post-reader",
    viewer: "reader",
    path: `/p/${SITE}/e/alerts-wait`,
    wait: ".cap-rich-editor-surface",
  },
  {
    name: "post-checks",
    viewer: "owner",
    path: `/p/${SITE}/e/alerts-wait?tab=checks`,
    wait: ".cap-rich-editor-surface",
  },
  { name: "ai-draft", viewer: "owner", path: `/p/${SITE}/e/counting-what-the-build-skips/ai/1` },
  { name: "transcript-draft", viewer: "owner", path: `/p/${SITE}/e/alerts-wait/transcript/4` },
  {
    name: "post-history",
    viewer: "owner",
    path: `/p/${SITE}/e/${REFRESH}`,
    wait: ".cap-rich-editor-surface",
  },
  { name: "history", viewer: "owner", path: `/p/${SITE}/e/${REFRESH}/history` },
  { name: "history-reader", viewer: "reader", path: `/p/${SITE}/e/${REFRESH}/history` },
  {
    name: "history-source",
    viewer: "owner",
    path: `/p/${SITE}/e/${REFRESH}/history`,
    after: openOldestSource,
  },
  {
    name: "history-diff",
    viewer: "owner",
    path: `/p/${SITE}/e/${REFRESH}/history`,
    after: (page) => compareOutermost(page, ".cap-patch"),
  },
  {
    name: "history-diff-word",
    viewer: "owner",
    path: `/p/${SITE}/e/${REFRESH}/history`,
    after: async (page) => {
      await compareOutermost(page, ".cap-patch");
      await chooseByWord(page);
      await page.waitForSelector(".cap-compare[data-cap]", { timeout: 30_000 });
      await page.waitForTimeout(600);
    },
  },
  {
    name: "history-draft-compare",
    viewer: "owner",
    path: `/p/${SITE}/e/${REFRESH}/history?compare=site`,
    wait: ".cap-patch",
  },
  {
    name: "history-ai-compare",
    viewer: "owner",
    path: `/p/${SITE}/e/${REFRESH}/history?compare=ai&ai=2`,
    wait: ".cap-patch",
  },
  {
    name: "history-problem",
    viewer: "owner",
    path: `/p/${SITE}/e/${REFRESH}/history?version=nope`,
  },
  {
    name: "site-select",
    viewer: "owner",
    path: `/p/${SITE}`,
    after: (page) =>
      selectPosts(page, [
        "Counting what the build skips",
        "What a carrel is for",
        "How the index refreshes",
      ]),
  },
  {
    name: "site-select-editor",
    viewer: "editor",
    path: `/p/${SITE}`,
    after: (page) =>
      selectPosts(page, [
        "Counting what the build skips",
        "Why the monitor waits before it pages you",
      ]),
  },
  {
    name: "site-bulk-delete",
    viewer: "owner",
    path: `/p/${SITE}?trashed=1`,
    after: async (page) => {
      await selectPosts(page, ["An outline that did not hold"]);
      await press(page, "button", /^Delete for good/, "alertdialog");
    },
  },
  { name: "site-trash", viewer: "owner", path: `/p/${SITE}?trashed=1` },
  {
    name: "site-bulk-result",
    viewer: "editor",
    path: `/p/${SITE}`,
    after: async (page) => {
      await tagPosts(page, [
        "Counting what the build skips",
        "Why the monitor waits before it pages you",
        "Getting started",
      ]);
    },
  },
  { name: "unpublish", viewer: "owner", path: `/p/${SITE}/e/alerts-wait/unpublish` },
  { name: "not-found", viewer: "owner", path: "/p/nowhere" },

  // The states a person reaches by acting: dialogs, menus and the publish controls.
  {
    name: "menu-sheet",
    viewer: "owner",
    path: "/",
    // The header's Menu button, and so its sheet, exists only on a phone.
    after: async (page) => {
      const menu = page.getByRole("button", { name: /^Menu$/ });
      if (!(await menu.isVisible())) return;
      await menu.click();
      await page.getByRole("dialog").first().waitFor();
      await page.waitForTimeout(300);
    },
  },
  {
    name: "flags-dismiss",
    viewer: "owner",
    path: `/p/${SITE}/flags`,
    after: (page) => press(page, "button", /^Dismiss/, "alertdialog"),
  },
  {
    name: "media-select",
    viewer: "owner",
    path: `/p/${SITE}/media`,
    after: async (page) => {
      await page
        .getByRole("checkbox", { name: /^Select/ })
        .first()
        .setChecked(true, { force: true });
      await page.getByRole("region", { name: "Bulk actions" }).waitFor();
      await page.waitForTimeout(300);
    },
  },
  {
    name: "media-empty-trash",
    viewer: "owner",
    path: `/p/${SITE}/media?view=trash`,
    after: (page) => press(page, "button", /^Empty Trash/, "alertdialog"),
  },
  {
    name: "media-delete",
    viewer: "owner",
    path: `/p/${SITE}/media?view=trash`,
    open: "media",
    after: (page) => press(page, "button", /^Delete for good/, "alertdialog"),
  },
  {
    name: "post-discard",
    viewer: "owner",
    path: `/p/${SITE}/e/what-a-carrel-is-for`,
    wait: ".cap-rich-editor-surface",
    after: (page) => press(page, "button", /^Discard unsaved changes/, "alertdialog"),
  },
  {
    name: "post-schedule",
    viewer: "owner",
    path: `/p/${SITE}/e/counting-what-the-build-skips`,
    wait: ".cap-rich-editor-surface",
    after: (page) => press(page, "button", /^Schedule/, "dialog"),
  },
  {
    name: "post-first-publish",
    viewer: "owner",
    path: `/p/${SITE}/e/counting-what-the-build-skips?tab=checks`,
    wait: ".cap-rich-editor-surface",
    after: (page) => press(page, "button", /^Publish$/, "alertdialog"),
  },
  {
    name: "post-library",
    viewer: "owner",
    path: `/p/${SITE}/e/alerts-wait`,
    wait: ".cap-rich-editor-surface",
    after: (page) => press(page, "button", /^Insert from library/, "dialog"),
  },
  {
    name: "post-link-palette",
    viewer: "owner",
    path: `/p/${SITE}/e/alerts-wait`,
    wait: ".cap-rich-editor-surface",
    after: async (page) => {
      await page.locator(".cap-rich-editor-surface").click();
      await page.keyboard.press("Control+K");
      await page.getByRole("combobox").first().waitFor();
    },
  },
  {
    name: "post-slash-menu",
    viewer: "owner",
    path: `/p/${SITE}/e/what-a-carrel-is-for`,
    wait: ".cap-rich-editor-surface",
    after: async (page) => {
      await endOfText(page);
      await page.keyboard.type("\n\n/");
      await page.getByText("Figure", { exact: false }).first().waitFor();
      // Typing steps the chrome back by design; a mouse move brings it back, and that is the screen scanned.
      await page.mouse.move(180, 300);
      await page.waitForTimeout(400);
    },
    restore: discardDraft,
  },
  {
    name: "post-markdown-mode",
    viewer: "owner",
    path: `/p/${SITE}/e/alerts-wait`,
    wait: ".cap-rich-editor-surface",
    after: (page) =>
      page
        .getByRole("radio", { name: "Markdown" })
        .check({ force: true })
        .then(() => page.locator(".cm-editor").waitFor()),
    restore: (page) => page.evaluate(() => localStorage.removeItem("carrel:editor-mode")),
  },
  {
    name: "post-source-block",
    viewer: "owner",
    path: `/p/${SITE}/e/what-a-carrel-is-for`,
    wait: ".cap-rich-editor-surface",
    after: async (page) => {
      await endOfText(page);
      await page.getByRole("button", { name: "Figure", exact: true }).click();
      await page.locator(".cap-rich-editor-src-text").last().waitFor();
    },
    restore: discardDraft,
  },
  {
    name: "post-split",
    viewer: "owner",
    path: `/p/${SITE}/e/alerts-wait`,
    wait: ".cap-rich-editor-surface",
    after: (page) =>
      page
        .getByRole("radio", { name: "Split" })
        .check({ force: true })
        .then(() => page.waitForTimeout(800)),
  },
  {
    name: "social-reject",
    viewer: "owner",
    path: "/social",
    after: (page) => press(page, "button", /^Reject/, "alertdialog"),
  },
  {
    name: "book-dismiss",
    viewer: "owner",
    path: `/b/${BOOK}/f/chapters/02-the-crossing/01-the-chain.md?tab=checks`,
    wait: ".cap-rich-editor-surface",
    after: (page) => press(page, "button", /^Dismiss/, "alertdialog"),
  },
  {
    name: "people-disable",
    viewer: "owner",
    path: "/people",
    after: async (page) => {
      await page
        .getByRole("button", { name: /^Disable/ })
        .first()
        .click();
      await page.getByRole("button", { name: /Undo/ }).waitFor();
    },
    // The harness's database is shared by every scan, so the person is enabled again afterwards.
    restore: async (page) => {
      await page.getByRole("button", { name: /Undo/ }).click();
      await page.getByText("is enabled again").waitFor();
    },
  },
];
