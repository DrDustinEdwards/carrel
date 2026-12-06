// Google Docs through the service account: read a Doc with its pending suggestions and
// its comments, lay edits in as suggestions, comment, and, on Dustin's own ask, write directly, accept or reject, and
// take a change back. One path for every AI: the MCP tools call these functions and nothing else reaches a Doc. The
// rules live here and in service-account.server.ts:
//
// - Owner only, and only a Doc in the manuscripts index (the shared folder), so a Doc someone shared with the
//   robot elsewhere is out of reach.
// - A change to a Doc's text is a suggestion unless the call asks for a direct write, and an accept is a direct
//   change too; both are refused on a Doc Dustin locked "suggest only", and every tool is refused on one he locked
//   "no AI" (doc_locks, set on Desk's Manuscripts page).
// - Every suggestion and comment says which AI made it and why, in the Doc itself, and every change is a row in
//   doc_edits. A direct write keeps the text it replaced and the whole Doc's text before it, so it can be taken
//   back, and emails Dustin by his Docs email setting (each write, a daily summary, or off).
// An AI names text by quoting it. Carrel turns the quote into Google's positions from a fresh read, so no AI does
// position arithmetic, and a quote that is not found exactly once is refused rather than guessed at.

import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { docLocks, manuscripts } from "~/db/schema";
import { AiRefusal } from "~/lib/ai.server";
import { requireOwner, type Viewer } from "~/lib/people.server";
import { EXPORT_TYPES, saClient } from "./service-account.server";

export type Fetch = typeof fetch;

export const DOCS = "https://docs.googleapis.com/v1/documents";
export const GOOGLE_DOC = "application/vnd.google-apps.document";
export const GOOGLE_SLIDES = "application/vnd.google-apps.presentation";
export const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
/** The files the AI tools reach: Docs, Slides and Sheets in the manuscripts index. */
export const AI_FILES = [GOOGLE_DOC, GOOGLE_SLIDES, GOOGLE_SHEET];
/** The most text one read returns, in characters; a longer Doc is read by tab or by heading. */
export const READ_LIMIT = 100_000;
export const MAX = {
  quote: 2000,
  text: 20_000,
  reason: 1000,
  label: 1800,
  edits: 50,
  ids: 100,
} as const;
/** The words kept on each side of a direct write, so undo finds the passage again. */
export const CONTEXT = 40;
/** The most of a Doc's text kept from before a direct write; a longer Doc keeps the tab the write touched. */
export const BEFORE_LIMIT = 1_000_000;
/** A stand-in for each character position taken by something that is not text (an image, a page break). */
const OBJECT = "￼";

type Run = {
  content?: string;
  suggestedInsertionIds?: string[];
  suggestedDeletionIds?: string[];
  textStyle?: {
    bold?: boolean;
    italic?: boolean;
    strikethrough?: boolean;
    link?: { url?: string };
  };
};
type ParagraphElement = { startIndex?: number; endIndex?: number; textRun?: Run } & Record<
  string,
  unknown
>;
export type Content = {
  startIndex?: number;
  endIndex?: number;
  paragraph?: {
    elements?: ParagraphElement[];
    paragraphStyle?: { namedStyleType?: string };
    bullet?: { listId?: string; nestingLevel?: number };
  };
  table?: { tableRows?: { tableCells?: { content?: Content[] }[] }[] };
  tableOfContents?: { content?: Content[] };
};
export type Tab = {
  tabProperties?: { tabId?: string; title?: string };
  documentTab?: {
    body?: { content?: Content[] };
    lists?: Record<
      string,
      { listProperties?: { nestingLevels?: { glyphType?: string; glyphSymbol?: string }[] } }
    >;
    /** Where each comment thread sits (a thread's anchorId), in Google's positions. */
    commentAnchors?: Record<string, { ranges?: { startIndex?: number; endIndex?: number }[] }>;
  };
  childTabs?: Tab[];
};
type Post = {
  postId?: string;
  content?: string;
  author?: { displayName?: string; me?: boolean };
  createTime?: string;
  deleted?: boolean;
  commentAction?: string;
  suggestionAction?: string;
};
export type Thread = {
  commentId?: string;
  anchorId?: string;
  suggestionId?: string;
  headPost?: Post;
  replies?: Post[];
  status?: string;
  plainTextQuote?: string;
  summaryText?: string;
};
export type GoogleDoc = {
  documentId: string;
  title: string;
  revisionId?: string;
  tabs?: Tab[];
  comments?: Thread[];
  suggestions?: Thread[];
};

type Seg = {
  start: number;
  end: number;
  text: string;
  state: "plain" | "inserted" | "deleted" | "object";
  /** The pending suggestions an inserted or deleted piece belongs to. */
  ids?: string[];
};
/** One paragraph (or table cell paragraph): its pieces in order, each with the positions Google gave it. */
export type Para = { tabId: string; tabTitle: string; heading: number; segs: Seg[] };

function segmentOf(el: ParagraphElement): Seg | null {
  if (el.startIndex === undefined || el.endIndex === undefined) return null;
  const run = el.textRun;
  if (!run || run.content === undefined)
    return {
      start: el.startIndex,
      end: el.endIndex,
      text: OBJECT.repeat(el.endIndex - el.startIndex),
      state: "object",
    };
  const state = run.suggestedInsertionIds?.length
    ? "inserted"
    : run.suggestedDeletionIds?.length
      ? "deleted"
      : "plain";
  const ids = state === "inserted" ? run.suggestedInsertionIds : run.suggestedDeletionIds;
  return {
    start: el.startIndex,
    end: el.endIndex,
    text: run.content,
    state,
    ...(state !== "plain" ? { ids } : {}),
  };
}

function headingOf(style?: string): number {
  const m = /^HEADING_(\d)$/.exec(style ?? "");
  return m ? Number(m[1]) : style === "TITLE" ? 1 : 0;
}

function collect(
  content: Content[] | undefined,
  tab: { id: string; title: string },
  out: Para[],
): void {
  for (const c of content ?? []) {
    if (c.paragraph) {
      const segs = (c.paragraph.elements ?? []).map(segmentOf).filter((s): s is Seg => s !== null);
      out.push({
        tabId: tab.id,
        tabTitle: tab.title,
        heading: headingOf(c.paragraph.paragraphStyle?.namedStyleType),
        segs,
      });
    } else if (c.table) {
      for (const row of c.table.tableRows ?? [])
        for (const cell of row.tableCells ?? []) collect(cell.content, tab, out);
    } else if (c.tableOfContents) collect(c.tableOfContents.content, tab, out);
  }
}

export function openSuggestions(doc: GoogleDoc): Set<string> {
  return new Set(
    (doc.suggestions ?? [])
      .filter((t) => (t.status ?? "OPEN") === "OPEN" && t.suggestionId)
      .map((t) => t.suggestionId!),
  );
}

/** Every paragraph of every tab, child tabs after their parent, in reading order. */
export function paragraphsOf(doc: GoogleDoc): Para[] {
  const out: Para[] = [];
  const walk = (tabs: Tab[] | undefined) => {
    for (const tab of tabs ?? []) {
      const id = tab.tabProperties?.tabId ?? "";
      collect(tab.documentTab?.body?.content, { id, title: tab.tabProperties?.title ?? "" }, out);
      walk(tab.childTabs);
    }
  };
  walk(doc.tabs);
  return out;
}

/** A paragraph as an AI reads it: a pending insertion in {+ +}, a pending deletion in [- -], no final newline. */
export function paraText(p: Para): string {
  const text = p.segs
    .map((s) =>
      s.state === "inserted" ? `{+${s.text}+}` : s.state === "deleted" ? `[-${s.text}-]` : s.text,
    )
    .join("");
  return text.replace(/\n$/, "");
}

export type Posts = { author: string; at: string | null; text: string; action?: string }[];

export function postsOf(t: Thread): Posts {
  return [t.headPost, ...(t.replies ?? [])]
    .filter((p): p is Post => !!p && !p.deleted)
    .map((p) => ({
      author: p.author?.displayName ?? "unknown",
      at: p.createTime ?? null,
      text: p.content ?? "",
      ...((p.commentAction && p.commentAction !== "NO_COMMENT_ACTION_CHANGE") ||
      (p.suggestionAction && p.suggestionAction !== "NO_SUGGESTION_ACTION_CHANGE")
        ? { action: p.commentAction ?? p.suggestionAction }
        : {}),
    }));
}

export async function googleError(res: Response, what: string): Promise<never> {
  let detail = "";
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    detail = body.error?.message ? `: ${body.error.message}` : "";
  } catch {
    /* no body */
  }
  if (res.status === 403 || res.status === 404)
    throw new AiRefusal(
      `Google would not ${what} (${res.status}${detail}). The file must be shared with Carrel's service account as an Editor, and its API turned on in the Google project.`,
    );
  throw new AiRefusal(`Google did not ${what} (${res.status}${detail}).`);
}

export type DocLock = "suggest-only" | "no-ai";
/** What a call does to a Doc: read or suggest (allowed unless locked "no AI"), or change its text directly. */
type Need = "read" | "suggest" | "write";

/**
 * The index's row for a file, once the lock allows what the call needs: only a file of the kinds given, in the shared
 * folder, is reachable, never one Dustin locked "no AI", and a direct change never one he locked "suggest only".
 */
export async function indexedFile(
  env: Env,
  viewer: Viewer,
  fileId: string,
  need: Need,
  kinds: string[],
) {
  requireOwner(viewer);
  const lock = await drizzle(env.DB)
    .select({ lock: docLocks.lock })
    .from(docLocks)
    .where(eq(docLocks.fileId, fileId))
    .get();
  if (lock?.lock === "no-ai")
    throw new AiRefusal("Dustin locked this Doc against AI in Carrel: no AI reads or changes it.");
  if (lock?.lock === "suggest-only" && need === "write")
    throw new AiRefusal(
      "Dustin locked this Doc to suggestions only: no direct write or accept. Suggest the change instead.",
    );
  const row = await drizzle(env.DB)
    .select()
    .from(manuscripts)
    .where(and(eq(manuscripts.fileId, fileId), inArray(manuscripts.mimeType, kinds)))
    .get();
  if (!row && kinds.length === 1) {
    const other = await drizzle(env.DB)
      .select({ id: manuscripts.fileId })
      .from(manuscripts)
      .where(and(eq(manuscripts.fileId, fileId), inArray(manuscripts.mimeType, AI_FILES)))
      .get();
    if (other)
      throw new AiRefusal(
        "That is a Slides or Sheets file, and this works on Google Docs only. carrel_read_doc, carrel_comment_doc and carrel_change_doc reach Slides and Sheets.",
      );
  }
  if (!row)
    throw new AiRefusal(
      kinds.length > 1
        ? "That is not a Google Doc, Slides or Sheets file in the manuscripts index. List them with carrel_list_docs (refresh: true if it was added a moment ago)."
        : "That is not a Google Doc in the manuscripts index. List them with carrel_list_docs (refresh: true if it was added a moment ago).",
    );
  return row;
}

/** A Google Doc in the index (the Docs-only tools: suggestions, review, undo, export). */
export const indexed = (env: Env, viewer: Viewer, docId: string, need: Need = "read") =>
  indexedFile(env, viewer, docId, need, [GOOGLE_DOC]);

export async function fetchDoc(env: Env, docId: string, fetcher?: Fetch): Promise<GoogleDoc> {
  const params = new URLSearchParams({
    includeTabsContent: "true",
    suggestionsViewMode: "SUGGESTIONS_INLINE",
    commentsViewMode: "COMMENTS_VIEW_MODE_INCLUDED",
  });
  const res = await saClient(env, fetcher).request("GET", `${DOCS}/${docId}?${params}`);
  if (!res.ok) return googleError(res, "read the Doc");
  return (await res.json()) as GoogleDoc;
}

export type DocRead = {
  docId: string;
  title: string;
  url: string;
  revisionId: string | null;
  tabs: { tabId: string; title: string; paragraphs: number; chars: number }[];
  /** The text read, with `{+inserted+}` and `[-deleted-]` marking what a pending suggestion would change. */
  text: string;
  truncated: boolean;
  suggestions: { id: string; status: string; summary: string; posts: Posts }[];
  comments: { id: string; status: string; quote: string; posts: Posts }[];
};

export async function readGoogleDoc(
  env: Env,
  viewer: Viewer,
  docId: string,
  opts: { tab?: string; heading?: string } = {},
  fetcher?: Fetch,
): Promise<DocRead> {
  const row = await indexed(env, viewer, docId);
  const doc = await fetchDoc(env, docId, fetcher);
  const all = paragraphsOf(doc);
  const tabs = [...new Map(all.map((p) => [p.tabId, p.tabTitle])).entries()].map(
    ([tabId, title]) => ({
      tabId,
      title,
    }),
  );
  let chosen = all;
  if (opts.tab) {
    const wanted = opts.tab.trim().toLowerCase();
    const tab = tabs.find((t) => t.tabId === opts.tab || t.title.toLowerCase() === wanted);
    if (!tab)
      throw new AiRefusal(
        `This Doc has no tab ${opts.tab}. Its tabs: ${tabs.map((t) => `${t.title} (${t.tabId})`).join(", ")}.`,
      );
    chosen = all.filter((p) => p.tabId === tab.tabId);
  }
  if (opts.heading) {
    const wanted = opts.heading.trim().toLowerCase();
    const at = chosen.findIndex(
      (p) => p.heading > 0 && paraText(p).trim().toLowerCase() === wanted,
    );
    if (at < 0) throw new AiRefusal(`No heading reads "${opts.heading}" in what was asked for.`);
    const level = chosen[at]!.heading;
    let end = chosen.findIndex((p, i) => i > at && p.heading > 0 && p.heading <= level);
    if (end < 0) end = chosen.length;
    chosen = chosen.slice(at, end);
  }
  const full = chosen.map(paraText).join("\n");
  return {
    docId,
    title: row.name || doc.title,
    url: row.webViewLink,
    revisionId: doc.revisionId ?? null,
    tabs: tabs.map((t) => {
      const own = all.filter((p) => p.tabId === t.tabId);
      return {
        ...t,
        paragraphs: own.length,
        chars: own.reduce((n, p) => n + paraText(p).length + 1, 0),
      };
    }),
    text: full.slice(0, READ_LIMIT),
    truncated: full.length > READ_LIMIT,
    suggestions: (doc.suggestions ?? []).map((t) => ({
      id: t.suggestionId ?? "",
      status: t.status ?? "OPEN",
      summary: t.summaryText ?? "",
      posts: postsOf(t),
    })),
    comments: (doc.comments ?? []).map((t) => ({
      id: t.commentId ?? "",
      status: t.status ?? "OPEN",
      quote: t.plainTextQuote ?? "",
      posts: postsOf(t),
    })),
  };
}

export type ExportFormat = keyof typeof EXPORT_TYPES;
export const EXPORT_FORMATS = Object.keys(EXPORT_TYPES) as ExportFormat[];

/**
 * A Doc in the index as Markdown, Word, PDF or plain text, through Drive's export (at most 10 MB, Google's limit).
 * Reading it is all this does, so it needs only what a read needs: the Owner, and a Doc not locked "no AI".
 */
export async function exportGoogleDoc(
  env: Env,
  viewer: Viewer,
  docId: string,
  format: ExportFormat,
  fetcher?: Fetch,
): Promise<{ name: string; type: string; body: ArrayBuffer }> {
  const row = await indexed(env, viewer, docId);
  const type = EXPORT_TYPES[format];
  if (!type) throw new AiRefusal(`format is one of ${EXPORT_FORMATS.join(", ")}.`);
  const res = await saClient(env, fetcher).request(
    "GET",
    `https://www.googleapis.com/drive/v3/files/${docId}/export?mimeType=${encodeURIComponent(type)}`,
  );
  if (!res.ok) return googleError(res, "export the Doc");
  return { name: row.name, type, body: await res.arrayBuffer() };
}
