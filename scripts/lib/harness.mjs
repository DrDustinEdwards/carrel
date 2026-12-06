// Starts the screen harness (vite dev over test/harness) and opens screens in headless Chromium.
// Shared by check-a11y.mjs (the accessibility scan) and screens.mjs (screenshots for a human to look at).

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

import { chromium } from "playwright";

import { VIEWERS } from "./screen-steps.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const VITE = join(ROOT, "node_modules", "vite", "bin", "vite.js");

/**
 * Built, then previewed, not run under `vite dev`: dev injects its styles through script, which the
 * app's Content Security Policy refuses, and the page must be what a deploy would serve.
 */
export async function startHarness(port = 5199) {
  execFileSync(process.execPath, [VITE, "build", "--config", "vite.harness.config.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const child = spawn(
    process.execPath,
    [
      VITE,
      "preview",
      "--config",
      "vite.harness.config.ts",
      "--port",
      String(port),
      "--strictPort",
      "--host",
      "127.0.0.1",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const origin = `http://127.0.0.1:${port}`;
  const stop = () => {
    child.kill("SIGTERM");
  };
  for (let i = 0; i < 120; i++) {
    await sleep(2000);
    try {
      const res = await fetch(origin, {
        headers: { "x-harness-viewer": VIEWERS.owner },
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) return { origin, stop };
      if (res.status >= 500) {
        stop();
        throw new Error(`the harness answered ${res.status} for /\n${output.slice(-4000)}`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("the harness")) throw error;
    }
    if (child.exitCode !== null) throw new Error(`the harness exited\n${output.slice(-4000)}`);
  }
  stop();
  throw new Error(`the harness did not come up\n${output.slice(-4000)}`);
}

/** The bundled Chromium when Playwright has one, else the one in PLAYWRIGHT_BROWSERS_PATH (a sandbox's). */
export async function launch() {
  try {
    return await chromium.launch();
  } catch (error) {
    const base = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "";
    const dir =
      base && existsSync(base)
        ? readdirSync(base).find((d) => /^chromium-\d+$/.test(d))
        : undefined;
    if (!dir) throw error;
    return chromium.launch({ executablePath: join(base, dir, "chrome-linux", "chrome") });
  }
}

const COLORS = ["#8c5fd2", "#2f7d6d", "#c0803b", "#4a78b5", "#b8566f", "#6b7f3a"];
/** @param {string} url */
const picture = (url) => {
  const n = url.split("").reduce((a, c) => a + c.charCodeAt(0), 0);
  const c = COLORS[n % COLORS.length];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320"><rect width="320" height="320" fill="${c}" opacity="0.28"/><circle cx="${90 + (n % 120)}" cy="140" r="56" fill="${c}" opacity="0.8"/><rect x="40" y="220" width="240" height="14" rx="7" fill="${c}" opacity="0.6"/></svg>`;
};

/**
 * A page for one viewer, in one theme at one size, with the site's pictures answered locally.
 * @param {import("playwright").Browser} browser
 * @param {string} origin
 * @param {{ viewer: keyof typeof VIEWERS; theme: "light" | "dark"; width: number; height: number }} options
 */
export async function open(browser, origin, { viewer, theme, width, height }) {
  const context = await browser.newContext({
    viewport: { width, height },
    colorScheme: theme,
    extraHTTPHeaders: { "x-harness-viewer": VIEWERS[viewer] },
    reducedMotion: "reduce",
  });
  // A WebSocket (a file's room) carries no extra headers, so the viewer is named in a cookie too.
  await context.addCookies([
    { name: "harness-viewer", value: encodeURIComponent(VIEWERS[viewer]), url: origin },
  ]);
  await context.route("https://site.test/**", (route) => {
    const url = route.request().url();
    return /\/media\//.test(url)
      ? route.fulfill({ status: 200, contentType: "image/svg+xml", body: picture(url) })
      : route.fulfill({ status: 404, body: "" });
  });
  const page = await context.newPage();
  return { page, context };
}

/**
 * @param {import("playwright").Page} page
 * @param {string} origin
 * @param {{ path: string; wait?: string; open?: string; after?: (page: import("playwright").Page) => Promise<void> }} screen
 */
export async function visit(page, origin, screen) {
  const response = await page.goto(`${origin}${screen.path}`, { waitUntil: "load" });
  if (screen.wait) await page.waitForSelector(screen.wait, { timeout: 30_000 });
  // Hydration finishes a beat after load; a screen with its own marker waits for that instead.
  await page.waitForTimeout(screen.wait ? 600 : 900);
  if (screen.open === "media") {
    const href = await page.locator(".cap-media-open").first().getAttribute("href");
    if (href) {
      await page.goto(new URL(href, origin).href, { waitUntil: "load" });
      await page.waitForTimeout(900);
    }
  }
  if (screen.after) await screen.after(page);
  return response;
}
