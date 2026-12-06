// The steps a screen takes before it is photographed or scanned: typing, selecting, opening a dialog. screens-desk.mjs and
// screens-posts.mjs say which screens exist; harness.mjs serves the app and opens them.

/** @typedef {import("playwright").Page} Page */

export const VIEWERS = {
  owner: "dustin@harness.invalid",
  editor: "rosa@harness.invalid",
  reader: "sam@harness.invalid",
};

export const SITE = "dustinedwards-info";
export const REFRESH = "how-the-index-refreshes";
export const BOOK = "paluxy-portal";

/**
 * Puts back a post a screen typed into: lets the typing reach the file's room, then discards it, so the next
 * size or theme opens the same text and not the draft the last one left.
 */
export async function discardDraft(/** @type {import("playwright").Page} */ page) {
  await page.waitForTimeout(1800);
  await page.evaluate(async () => {
    // In the page: its own globals, which this file's Node types do not describe.
    const w = /** @type {any} */ (globalThis);
    const body = new FormData();
    body.set("intent", "discard");
    await fetch(w.location.pathname, { method: "POST", body });
  });
}

/**
 * Puts the caret at the end of the formatted editor's last paragraph. Through the browser's selection,
 * which ProseMirror follows: on a phone the fixed tab bar can sit over the end of the text, and a
 * click there does not always reach it.
 */
export async function endOfText(/** @type {import("playwright").Page} */ page) {
  await page.evaluate(() => {
    // In the page: its own globals, which this file's Node types do not describe.
    const w = /** @type {any} */ (globalThis);
    const surface = w.document.querySelector(".cap-rich-editor-surface");
    const last = [...surface.querySelectorAll(":scope > p")].at(-1) ?? surface;
    surface.focus();
    const range = w.document.createRange();
    range.selectNodeContents(last);
    range.collapse(false);
    const selection = w.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  await page.waitForTimeout(100);
}

/** Opens the header search and types a query, for the screen of the palette with results. */
export async function searchFor(
  /** @type {import("playwright").Page} */ page,
  /** @type {string} */ query,
) {
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill(query);
  await page.getByRole("option").first().waitFor();
}

/**
 * Sets Home's first row aside with its l key, as a keyboard user would, and waits for the message that offers Undo.
 */
export async function laterFirstRow(/** @type {import("playwright").Page} */ page) {
  await page.locator(".cap-need-row .cap-row-title a").first().focus();
  await page.keyboard.press("l");
  await page.getByText("Set for later, until tomorrow morning").waitFor();
  // The header's count follows once Home's loaders have run again.
  await page.waitForTimeout(1500);
}

/** Brings back every row set aside, so the next size or theme opens Home as seeded. */
export async function bringAllBack(/** @type {import("playwright").Page} */ page) {
  await page.goto(new URL("/?show=later", page.url()).href);
  for (const button of await page.getByRole("button", { name: "Bring back" }).all()) {
    await button.click();
    await page.waitForLoadState("networkidle");
  }
}

/**
 * Ticks the posts and adds the tag "colophon" from the bulk bar, then waits for each post's outcome.
 * @param {Page} page
 * @param {string[]} titles
 */
export async function tagPosts(page, titles) {
  await selectPosts(page, titles);
  await page
    .getByRole("region", { name: /^Bulk actions/ })
    .getByLabel("Tag")
    .fill("colophon");
  await page.getByRole("button", { name: /^Add tag$/ }).click();
  await page.locator(".cap-bulk-results").waitFor();
  await page.waitForTimeout(600);
}

/**
 * Ticks the rows of the posts list whose titles are named, and waits for the bulk bar to say so.
 * @param {Page} page
 * @param {string[]} titles
 */
export async function selectPosts(page, titles) {
  for (const title of titles)
    await page.getByRole("checkbox", { name: new RegExp(`^Select ${title}`) }).check();
  await page
    .getByRole("region", { name: "Bulk actions" })
    .getByText(`${titles.length} selected`)
    .waitFor();
  await page.waitForTimeout(400);
}

/**
 * Ticks the first `count` rows of the Mentions table, and waits for the bulk bar to say so. Rows are
 * named by their sender, and several senders are unnamed, so they are taken by position.
 * @param {Page} page
 * @param {number} count
 */
export async function selectMentions(page, count) {
  // The boxes are controlled: a click before the page has hydrated is undone when React takes over, so
  // each click is repeated until the bar's count says it landed, never a fixed wait.
  const boxes = page.getByRole("checkbox", { name: /^Select the mention from/ });
  const bar = page.getByRole("region", { name: "Bulk actions" });
  for (let i = 0; i < count; i++) {
    for (let attempt = 1; ; attempt++) {
      await boxes.nth(i).click();
      try {
        await bar.getByText(`${i + 1} selected`).waitFor({ timeout: 3_000 });
        break;
      } catch (error) {
        if (attempt === 8) throw error;
      }
    }
  }
  await page.waitForTimeout(400);
}

/**
 * Presses a button that opens a dialog, repeating the click until the dialog is there: the button is
 * wired by React, so a click before hydration does nothing.
 * @param {Page} page
 * @param {RegExp} name
 * @param {"dialog" | "alertdialog"} opens
 */
export async function pressUntilOpen(page, name, opens) {
  for (let attempt = 1; ; attempt++) {
    await page.getByRole("button", { name }).first().click();
    try {
      await page.getByRole(opens).first().waitFor({ timeout: 3_000 });
      break;
    } catch (error) {
      if (attempt === 8) throw error;
    }
  }
  await page.waitForTimeout(300);
}

/**
 * Opens the source of the oldest revision on the history page.
 * @param {Page} page
 */
export async function openOldestSource(page) {
  await page.locator(".cap-hist .cap-row-title a").last().click();
  await page.getByLabel("Source of this revision").waitFor();
}

/**
 * Chooses the By word view on the history page, retrying until the hydrated handler has acted.
 * @param {Page} page
 */
export async function chooseByWord(page) {
  // The switch is a controlled radio: a click before the page has hydrated is undone when React takes
  // over, and Playwright's check() then fails on "did not change its state". Click until the address
  // carries by=word, which only the hydrated handler writes.
  const radio = page.getByRole("radio", { name: "By word" });
  for (let attempt = 1; ; attempt++) {
    await radio.click({ force: true });
    try {
      await page.waitForURL(/[?&]by=word\b/, { timeout: 3_000 });
      return;
    } catch (error) {
      if (attempt === 8) throw error;
    }
  }
}

/**
 * Picks the newest and the oldest revision, compares them, and waits for the view named by `ready`.
 * @param {Page} page
 * @param {string} ready
 */
export async function compareOutermost(page, ready) {
  const boxes = page.getByRole("checkbox", { name: /^Compare this version/ });
  await boxes.first().check();
  await boxes.last().check();
  await page.getByRole("link", { name: "Compare 2 versions" }).click();
  await page.waitForSelector(ready, { timeout: 30_000 });
  await page.waitForTimeout(400);
}

/**
 * Presses the first button whose name matches and waits for the dialog it opens.
 * @param {Page} page
 * @param {"button"} role
 * @param {RegExp} name
 * @param {"dialog" | "alertdialog"} opens
 */
export async function press(page, role, name, opens) {
  await page.getByRole(role, { name }).first().click();
  await page.getByRole(opens).first().waitFor();
  await page.waitForTimeout(300);
}
