// A fake Foxing for the tests and the screen harness: the one route Carrel sends a release's chapters to.

export const FOXING_ORIGIN = "https://foxing.test";
export const FOXING_KEY = "foxing-site-key-0123456789abcdef-0123";

/** Foxing as far as this route goes: it keeps what it was sent and answers a repeated change id with its first answer. */
export function fakeFoxing() {
  const requests: { url: URL; key: string | null; body: Record<string, unknown> }[] = [];
  const answers = new Map<string, string>();
  let fail: "network" | number | null = null;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({
      url,
      key: new Headers(init?.headers).get("authorization"),
      body,
    });
    if (fail === "network") throw new Error("timed out");
    if (fail)
      return Response.json(
        { error: "refused", message: "That picture is linked from another site." },
        { status: fail },
      );
    const changeId = url.searchParams.get("changeId")!;
    const made =
      answers.get(changeId) ??
      JSON.stringify({
        chapter: {
          id: (body.chapterId as string) ?? `ch${answers.size + 1}`,
          contentVersion: body.chapterId ? 2 : 1,
        },
      });
    answers.set(changeId, made);
    return new Response(made, { headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { requests, answers, fetch, failWith: (how: typeof fail) => (fail = how) };
}
