// mediaBytes reads a site's own image for the crop editor: same origin only, and never more than the site's
// upload limit, whatever the headers claim.

import { describe, expect, it } from "vitest";

import { mediaBytes } from "~/lib/media.server";

const ORIGIN = "https://site.example";
const LIMIT = 10;

function sourceOf(url: string) {
  return {
    site: { origin: ORIGIN },
    client: {
      meta: async () => ({ capabilities: { media: true, mediaUpload: { maxBytes: LIMIT } } }),
      media: { get: async () => ({ contentType: "image/png", bytes: 5, url }) },
    },
  } as unknown as Parameters<typeof mediaBytes>[0];
}

const answering = (body: BodyInit, headers: HeadersInit = {}) => {
  const asked: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response(body, { headers });
  }) as typeof fetch;
  return { fetcher, asked };
};

describe("a site's image bytes for the crop editor", () => {
  it("reads a file the site serves from its own origin", async () => {
    const { fetcher, asked } = answering(new Uint8Array([1, 2, 3]));
    const file = await mediaBytes(sourceOf("/media/a.png"), "a", fetcher);
    expect(asked).toEqual([`${ORIGIN}/media/a.png`]);
    expect(file?.type).toBe("image/png");
    expect(new Uint8Array(file!.bytes)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("does not fetch an absolute URL on another host", async () => {
    const { fetcher, asked } = answering(new Uint8Array([1]));
    expect(await mediaBytes(sourceOf("https://elsewhere.example/a.png"), "a", fetcher)).toBeNull();
    expect(asked).toEqual([]);
  });

  it("refuses a body longer than the limit even when its headers do not say so", async () => {
    const { fetcher } = answering(new Uint8Array(LIMIT + 1));
    expect(await mediaBytes(sourceOf("/media/a.png"), "a", fetcher)).toBeNull();
  });
});
