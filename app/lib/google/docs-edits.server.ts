// Turning an AI's quoted edits into a Google Doc's positions, and the record kept of each change: locating a quote exactly once,
// the batchUpdate requests, and the doc_edits row. Reading a Doc is docs.server.ts; making the change is docs-write.server.ts.

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { docEdits } from "~/db/schema";
import { AiRefusal, type AiSession } from "~/lib/ai.server";
import { type Viewer } from "~/lib/people.server";
import { saClient, type DocWrite } from "./service-account.server";
import {
  CONTEXT,
  DOCS,
  MAX,
  googleError,
  paragraphsOf,
  type Fetch,
  type GoogleDoc,
  type Para,
} from "./docs.server";

export type EditAsked =
  | { find: string; replace: string; reason?: string }
  | { insert_after: string; text: string; reason?: string };

/** Where a quote sits, with up to CONTEXT characters of plain text on each side in its paragraph. */
type Located = { start: number; end: number; tabId: string; prefix: string; suffix: string };

/** Where a quote sits: exactly once among the text no pending suggestion touches, inside one paragraph. */
export function locate(
  paras: Para[],
  quote: string,
  tabId: string | undefined,
  what: string,
): Located {
  if (!quote) throw new AiRefusal(`${what} is empty.`);
  if (quote.length > MAX.quote)
    throw new AiRefusal(`${what} is longer than ${MAX.quote} characters.`);
  if (quote.includes("\n"))
    throw new AiRefusal(`${what} spans paragraphs. Quote one paragraph's words.`);
  const hits: Located[] = [];
  for (const p of paras) {
    if (tabId && p.tabId !== tabId) continue;
    // Runs of plain text that sit next to each other are one span; a pending suggestion ends it.
    let span: { start: number; end: number; text: string } | null = null;
    const flush = () => {
      if (!span) return;
      // The paragraph's closing newline is not text a quote may take.
      const text = span.text.endsWith("\n") ? span.text.slice(0, -1) : span.text;
      for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1))
        hits.push({
          start: span.start + at,
          end: span.start + at + quote.length,
          tabId: p.tabId,
          prefix: text.slice(Math.max(0, at - CONTEXT), at),
          suffix: text.slice(at + quote.length, at + quote.length + CONTEXT),
        });
      span = null;
    };
    for (const s of p.segs) {
      if (s.state !== "plain") flush();
      else if (span && span.end === s.start) {
        span.end = s.end;
        span.text += s.text;
      } else {
        flush();
        span = { start: s.start, end: s.end, text: s.text };
      }
    }
    flush();
  }
  if (hits.length === 0)
    throw new AiRefusal(
      `${what} ("${quote.slice(0, 80)}") is not in the Doc as plain text. It may sit inside a pending suggestion, span two paragraphs, or differ in spacing or quotes. Read the Doc again and copy the words exactly.`,
    );
  if (hits.length > 1)
    throw new AiRefusal(
      `${what} ("${quote.slice(0, 80)}") appears ${hits.length} times. Quote more of the sentence so it appears once.`,
    );
  return hits[0]!;
}

export function tabIdOf(doc: GoogleDoc, tab: string | undefined): string | undefined {
  if (!tab) return undefined;
  const paras = paragraphsOf(doc);
  const wanted = tab.trim().toLowerCase();
  const found = paras.find((p) => p.tabId === tab || p.tabTitle.toLowerCase() === wanted);
  if (!found) throw new AiRefusal(`This Doc has no tab ${tab}.`);
  return found.tabId;
}

/** "Claude (Opus 5.5), through Carrel: tightened for length": which AI, and why. */
export function labelOf(session: AiSession, model: string | undefined, said: string): string {
  const who = model?.trim() ? `${session.client} (${model.trim().slice(0, 60)})` : session.client;
  const why = said.trim().slice(0, MAX.label);
  return why ? `${who}, through Carrel: ${why}` : `${who}, through Carrel`;
}

/** A batchUpdate to a Docs, Slides or Sheets file (`url` is the file's :batchUpdate address). */
export async function postBatch(
  env: Env,
  url: string,
  body: Record<string, unknown>,
  fetcher?: Fetch,
  opts: DocWrite = {},
): Promise<{
  suggestionResponses?: { createdSuggestionIds?: string[] }[];
  replies?: { insertComment?: { commentId?: string }; addCommentReply?: { postId?: string } }[];
  commentUpdateState?: string;
  writeControl?: { requiredRevisionId?: string };
}> {
  const res = await saClient(env, fetcher).request("POST", url, body, opts);
  if (!res.ok) return googleError(res, "apply the change");
  return (await res.json()) as Awaited<ReturnType<typeof postBatch>>;
}

export const batch = (
  env: Env,
  docId: string,
  body: Record<string, unknown>,
  fetcher?: Fetch,
  opts: DocWrite = {},
) => postBatch(env, `${DOCS}/${docId}:batchUpdate`, body, fetcher, opts);

export type EditKind = (typeof docEdits.$inferInsert)["kind"];

/** Records one change to a Doc, and marks the change it takes back, if any, as taken back. */
export async function recordEdit(
  env: Env,
  viewer: Viewer,
  session: AiSession,
  row: {
    fileId: string;
    kind: EditKind;
    model?: string;
    reason: string;
    change: unknown;
    googleIds?: string[];
    labeled?: boolean;
    beforeText?: string;
    undoes?: number;
  },
): Promise<number> {
  const d = drizzle(env.DB);
  const saved = await d
    .insert(docEdits)
    .values({
      fileId: row.fileId,
      personId: viewer.id,
      client: session.client,
      model: row.model?.trim() || null,
      kind: row.kind,
      reason: row.reason.slice(0, MAX.reason),
      change: JSON.stringify(row.change),
      googleIds: JSON.stringify(row.googleIds ?? []),
      labeled: row.labeled,
      beforeText: row.beforeText ?? null,
    })
    .returning({ id: docEdits.id })
    .get();
  if (row.undoes)
    await d
      .update(docEdits)
      .set({ undoneAt: new Date().toISOString() })
      .where(eq(docEdits.id, row.undoes));
  return saved.id;
}

export type Planned = {
  at: Located;
  insert: string;
  remove: boolean;
  quote: string;
  reason: string;
};

/** Each edit as asked, located from one fresh read: refused whole if any quote is missing, repeated or overlapping. */
export function planEdits(paras: Para[], edits: EditAsked[], tabId: string | undefined): Planned[] {
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > MAX.edits)
    throw new AiRefusal(`edits is a list of 1 to ${MAX.edits} edits.`);
  const planned = edits.map((edit, i): Planned => {
    const n = `Edit ${i + 1}`;
    if ("find" in edit) {
      if (typeof edit.replace !== "string" || edit.replace.length > MAX.text)
        throw new AiRefusal(
          `${n}: replace is text of at most ${MAX.text} characters ("" deletes).`,
        );
      const at = locate(paras, edit.find, tabId, `${n}: find`);
      return {
        at,
        insert: edit.replace,
        remove: true,
        quote: edit.find,
        reason: edit.reason ?? "",
      };
    }
    if (
      typeof edit.insert_after !== "string" ||
      typeof edit.text !== "string" ||
      !edit.text ||
      edit.text.length > MAX.text
    )
      throw new AiRefusal(
        `${n}: an insertion has insert_after (a quote) and text (1 to ${MAX.text} characters).`,
      );
    const at = locate(paras, edit.insert_after, tabId, `${n}: insert_after`);
    return {
      at,
      insert: edit.text,
      remove: false,
      quote: edit.insert_after,
      reason: edit.reason ?? "",
    };
  });
  // Edits may not touch each other: two changes to the same words would be ambiguous.
  const byStart = [...planned].sort((x, y) => x.at.start - y.at.start);
  for (let i = 1; i < byStart.length; i++)
    if (
      byStart[i]!.at.tabId === byStart[i - 1]!.at.tabId &&
      byStart[i]!.at.start < byStart[i - 1]!.at.end
    )
      throw new AiRefusal("Two edits quote overlapping words. Merge them into one edit.");
  return planned;
}

/** The batch's requests, last position first, so an earlier edit's text does not move a later one's positions. */
export function requestsOf(planned: Planned[]): {
  requests: Record<string, unknown>[];
  owner: number[];
} {
  const requests: Record<string, unknown>[] = [];
  const owner: number[] = [];
  for (const e of [...planned].sort((x, y) => y.at.start - x.at.start)) {
    const index = planned.indexOf(e);
    if (e.insert) {
      requests.push({
        insertText: { text: e.insert, location: { index: e.at.end, tabId: e.at.tabId } },
      });
      owner.push(index);
    }
    if (e.remove) {
      requests.push({
        deleteContentRange: {
          range: { startIndex: e.at.start, endIndex: e.at.end, tabId: e.at.tabId },
        },
      });
      owner.push(index);
    }
  }
  return { requests, owner };
}
