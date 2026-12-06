// The README names files by path. A path that no longer exists sends the reader (and the next session) to nothing.

import { describe, expect, it } from "vitest";

import readme from "../README.md?raw";

// Only the keys are read: the files themselves are never imported.
const files = new Set(
  Object.keys(
    import.meta.glob([
      "/app/**/*.*",
      "/test/**/*.*",
      "/scripts/**/*.*",
      "/docs/**/*.*",
      "/workers/**/*.*",
      "/www/**/*.*",
      "/drizzle/**/*.*",
    ]),
  ).map((k) => k.slice(1)),
);
const PATH =
  /`((?:app|test|scripts|docs|workers|www|drizzle)\/[\w./-]+\.(?:ts|tsx|mjs|js|json|jsonc|md|sql|css|html))`/g;

describe("README", () => {
  it("only names files that exist", () => {
    const named = [...new Set([...readme.matchAll(PATH)].map((m) => m[1]!))];
    expect(named.length).toBeGreaterThan(10);
    expect(named.filter((p) => !files.has(p))).toEqual([]);
  });
});
