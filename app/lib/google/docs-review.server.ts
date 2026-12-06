// What happens to a Doc's changes after they are made: accepting or rejecting a suggestion, the history and undo, a Doc's lock,
// comments, and the activity page. Reading is docs.server.ts, planning docs-edits.server.ts, writing docs-write.server.ts.

import { logEvent } from "@dustinedwards/site-runtime/log";
import { and, desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { docEdits, docLocks, manuscripts } from "~/db/schema";
import { AiRefusal, type AiSession } from "~/lib/ai.server";
import { requireOwner, type Viewer } from "~/lib/people.server";
import {
  DOCS,
  GOOGLE_DOC,
  MAX,
  fetchDoc,
  indexed,
  indexedFile,
  openSuggestions,
  paragraphsOf,
  type DocLock,
  type Fetch,
} from "./docs.server";
import {
  batch,
  labelOf,
  locate,
  postBatch,
  recordEdit,
  requestsOf,
  tabIdOf,
  type EditKind,
  type Planned,
} from "./docs-edits.server";
import {
  writeDone,
  type SuggestResult,
  type WriteResult,
  type WrittenEdit,
} from "./docs-write.server";

/** The kinds of change that are a suggestion or a comment, decided on in Docs, not a write on Dustin's ask. */
const SUGGESTED = new Set<EditKind>(["suggest", "comment", "reply", "resolve", "reopen"]);

const REVIEW = {
  accept: "acceptSuggestion",
  reject: "rejectSuggestion",
  withdraw: "deleteSuggestion",
} as const;
export type ReviewAction = keyof typeof REVIEW;

/** The suggestion ids Carrel laid in this Doc, by the AI that asked for each. */
async function carrelSuggestions(env: Env, docId: string) {
  const rows = await drizzle(env.DB)
    .select({ client: docEdits.client, googleIds: docEdits.googleIds })
    .from(docEdits)
    .where(and(eq(docEdits.fileId, docId), eq(docEdits.kind, "suggest")))
    .all();
  return rows.flatMap((r) =>
    (JSON.parse(r.googleIds) as string[]).map((id) => ({ id, client: r.client })),
  );
}

/**
 * How many of the suggestions AIs laid in a Doc through Carrel are still open (Home's "suggestions wait"),
 * or null when Google would not give the Doc. A Doc locked "no AI" is not read and counts none.
 */
export async function waitingIn(env: Env, docId: string, fetcher?: Fetch): Promise<number | null> {
  const ours = new Set((await carrelSuggestions(env, docId)).map((s) => s.id));
  if (ours.size === 0) return 0;
  const lock = await drizzle(env.DB)
    .select()
    .from(docLocks)
    .where(eq(docLocks.fileId, docId))
    .get();
  if (lock?.lock === "no-ai") return 0;
  try {
    const doc = await fetchDoc(env, docId, fetcher);
    return (doc.suggestions ?? []).filter(
      (t) => (t.status ?? "OPEN") === "OPEN" && t.suggestionId && ours.has(t.suggestionId),
    ).length;
  } catch (error) {
    logEvent("docs_waiting_unread", { docId, error: String(error) }, { level: "warn" });
    return null;
  }
}

/**
 * Accepts, rejects or withdraws open suggestions, named by id or as "every open one this AI made" (`by`). Accepting
 * is a direct change to the text, so it is refused on a Doc locked "suggest only"; withdrawing takes back only the
 * calling AI's own suggestions, as Google lets only a suggestion's author delete it.
 */
export async function reviewInDoc(
  env: Env,
  viewer: Viewer,
  session: AiSession,
  docId: string,
  input: {
    action: ReviewAction;
    suggestions?: string[];
    by?: string;
    reason?: string;
    model?: string;
  },
  fetcher?: Fetch,
): Promise<{ changeId: number; action: ReviewAction; suggestionIds: string[] }> {
  const request = REVIEW[input.action];
  if (!request) throw new AiRefusal("action is accept, reject or withdraw.");
  await indexed(env, viewer, docId, input.action === "accept" ? "write" : "suggest");
  const named = input.suggestions?.filter(Boolean) ?? [];
  if (named.length > 0 === Boolean(input.by?.trim()))
    throw new AiRefusal(
      "Name the suggestions (suggestions) or the AI whose open ones to take (by), not both.",
    );
  if (named.length > MAX.ids) throw new AiRefusal(`suggestions holds at most ${MAX.ids} ids.`);
  const doc = await fetchDoc(env, docId, fetcher);
  const open = openSuggestions(doc);
  const ours = await carrelSuggestions(env, docId);
  const ids = named.length
    ? named
    : [
        ...new Set(
          ours
            .filter((o) => o.client.toLowerCase() === input.by!.trim().toLowerCase())
            .map((o) => o.id),
        ),
      ].filter((id) => open.has(id));
  if (ids.length === 0) throw new AiRefusal(`${input.by} has no open suggestion in this Doc.`);
  const closed = ids.filter((id) => !open.has(id));
  if (closed.length)
    throw new AiRefusal(
      `Not an open suggestion in this Doc: ${closed.join(", ")}. Read the Doc again for the open ones.`,
    );
  if (input.action === "withdraw") {
    const own = new Set(ours.filter((o) => o.client === session.client).map((o) => o.id));
    const others = ids.filter((id) => !own.has(id));
    if (others.length)
      throw new AiRefusal(
        `Withdraw takes back only ${session.client}'s own suggestions through Carrel; these are not: ${others.join(", ")}. Reject them instead.`,
      );
  }
  await batch(
    env,
    docId,
    { requests: ids.map((id) => ({ [request]: { suggestionId: id } })) },
    fetcher,
    { direct: input.action === "accept" },
  );
  const changeId = await recordEdit(env, viewer, session, {
    fileId: docId,
    kind: input.action,
    model: input.model,
    reason: input.reason?.trim() || `${input.action} ${ids.length}`,
    change: { suggestions: ids, by: input.by ?? null },
    googleIds: ids,
  });
  return { changeId, action: input.action, suggestionIds: ids };
}

/** Everything Carrel changed in one Doc, newest first, each with the id carrel_undo_doc takes. */
export async function docHistory(env: Env, viewer: Viewer, docId: string, limit = 50) {
  await indexed(env, viewer, docId);
  const rows = await drizzle(env.DB)
    .select()
    .from(docEdits)
    .where(eq(docEdits.fileId, docId))
    .orderBy(desc(docEdits.id))
    .limit(limit)
    .all();
  return rows.map((r) => ({
    undo: String(r.id),
    what: r.kind,
    client: r.client,
    model: r.model,
    reason: r.reason,
    googleIds: JSON.parse(r.googleIds) as string[],
    at: r.createdAt,
    undoneAt: r.undoneAt,
  }));
}

/**
 * Takes one change back. A suggestion is withdrawn (those still open), a comment thread is deleted, and a direct write
 * puts the old text back where the written text still stands, word for word with the words around it. If it moved or
 * changed, nothing is written and the answer shows what it was, beside the Doc's text before the write.
 */
export async function undoInDoc(
  env: Env,
  viewer: Viewer,
  session: AiSession,
  docId: string,
  input: { change: string; reason?: string; model?: string },
  fetcher?: Fetch,
): Promise<
  | SuggestResult
  | WriteResult
  | { mode: "withdraw" | "delete-comment"; changeId: number; undone: string[] }
> {
  const row = await indexed(env, viewer, docId, "suggest");
  const ref = /^\d{1,12}$/.exec(input.change.trim());
  if (!ref) throw new AiRefusal("change is an id from carrel_undo_doc's list, such as 12.");
  const id = Number(ref[0]);
  const d = drizzle(env.DB);
  const reason = input.reason?.trim() || `undo ${input.change}`;
  const e = await d
    .select()
    .from(docEdits)
    .where(and(eq(docEdits.id, id), eq(docEdits.fileId, docId)))
    .get();
  if (!e) throw new AiRefusal(`There is no change ${input.change} in this Doc.`);
  if (e.undoneAt) throw new AiRefusal(`${input.change} was already taken back.`);
  if (SUGGESTED.has(e.kind)) {
    const ids = JSON.parse(e.googleIds) as string[];
    if (e.kind === "suggest") {
      const doc = await fetchDoc(env, docId, fetcher);
      const open = new Set(
        (doc.suggestions ?? [])
          .filter((t) => (t.status ?? "OPEN") === "OPEN")
          .map((t) => t.suggestionId),
      );
      const still = ids.filter((s) => open.has(s));
      if (still.length === 0)
        throw new AiRefusal(
          `${input.change}'s suggestions are no longer open: Dustin accepted or rejected them in Docs. To change accepted text back, ask for a direct write.`,
        );
      await batch(
        env,
        docId,
        { requests: still.map((s) => ({ deleteSuggestion: { suggestionId: s } })) },
        fetcher,
      );
      const changeId = await recordEdit(env, viewer, session, {
        fileId: docId,
        kind: "undo",
        model: input.model,
        reason,
        change: { withdrew: still },
        googleIds: still,
        undoes: id,
      });
      return { mode: "withdraw", changeId, undone: still };
    }
    if (e.kind === "comment" && ids[0]) {
      await batch(env, docId, { requests: [{ deleteComment: { commentId: ids[0] } }] }, fetcher);
      const changeId = await recordEdit(env, viewer, session, {
        fileId: docId,
        kind: "undo",
        model: input.model,
        reason,
        change: { deletedComment: ids[0] },
        googleIds: [ids[0]],
        undoes: id,
      });
      return { mode: "delete-comment", changeId, undone: [ids[0]] };
    }
    throw new AiRefusal(
      e.kind === "resolve"
        ? "A resolve is taken back by reopening: carrel_comment_doc with action reopen."
        : `A ${e.kind} is not taken back here; reply on the thread instead.`,
    );
  }
  if (e.kind !== "write")
    throw new AiRefusal(
      e.kind === "accept"
        ? "Accepted text is part of the Doc now. To change it back, ask for a direct write."
        : e.kind === "undo"
          ? "An undo is not undone; ask for the change again."
          : "A rejected or withdrawn suggestion cannot be brought back; suggest it again.",
    );
  const written = JSON.parse(e.change) as WrittenEdit[];
  const doc = await fetchDoc(env, docId, fetcher);
  const paras = paragraphsOf(doc);
  const moved: string[] = [];
  const planned: Planned[] = [];
  for (const [i, e] of written.entries()) {
    const quote = e.prefix + e.after + e.suffix;
    try {
      const at = locate(paras, quote, e.tab, `Edit ${i + 1}`);
      const start = at.start + e.prefix.length;
      const end = start + e.after.length;
      planned.push({
        at: { ...at, start, end },
        insert: e.before,
        remove: e.after.length > 0,
        quote: e.after,
        reason: "",
      });
    } catch {
      moved.push(
        `Edit ${i + 1}: "${e.after || "(deleted text)"}" is no longer where it was written; it replaced "${e.before || "(nothing)"}".`,
      );
    }
  }
  if (moved.length)
    throw new AiRefusal(
      `Nothing was changed: the written text moved or was edited since. ${moved.join(" ")} The Doc's text before the write is kept in Carrel (doc_edits ${id}); Dustin can restore it by hand or from Docs' version history.`,
    );
  // An insertion that is now empty (it deleted text) puts the old text in at its spot, with nothing to remove.
  const { requests } = requestsOf(
    planned.map((p) => (p.remove ? p : { ...p, at: { ...p.at, end: p.at.start } })),
  );
  if (requests.length === 0) throw new AiRefusal("That write changed nothing to take back.");
  await batch(
    env,
    docId,
    { requests, writeControl: { requiredRevisionId: doc.revisionId } },
    fetcher,
    {
      direct: true,
    },
  );
  return writeDone(env, viewer, session, row, {
    model: input.model,
    reason,
    edits: planned.map((p, i) => ({
      tab: p.at.tabId,
      before: written[i]!.after,
      after: written[i]!.before,
      prefix: written[i]!.prefix,
      suffix: written[i]!.suffix,
    })),
    undoes: id,
  });
}

export async function readDocLocks(
  db: D1Database,
  viewer: Viewer,
): Promise<Record<string, DocLock>> {
  requireOwner(viewer);
  const rows = await drizzle(db).select().from(docLocks).all();
  return Object.fromEntries(rows.map((r) => [r.fileId, r.lock]));
}

/** Sets a Doc's lock, or clears it with "open". */
export async function setDocLock(db: D1Database, viewer: Viewer, fileId: string, lock: string) {
  requireOwner(viewer);
  const d = drizzle(db);
  if (lock === "open") {
    await d.delete(docLocks).where(eq(docLocks.fileId, fileId));
    return;
  }
  if (lock !== "suggest-only" && lock !== "no-ai")
    throw new Response("Bad request", { status: 400 });
  const at = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;
  await d
    .insert(docLocks)
    .values({ fileId, lock })
    .onConflictDoUpdate({ target: docLocks.fileId, set: { lock, setAt: at } });
}

type CommentResult = { changeId: number; id: string | null; labeled: true };
export type CommentInput = {
  text?: string;
  quote?: string;
  reply_to?: string;
  action?: "resolve" | "reopen" | "";
  tab?: string;
  model?: string;
};
/** What a new comment is anchored on, as the fields of Google's insertComment, and the revision it was read at. */
export type CommentAnchor = { fields: Record<string, unknown> };

/**
 * A comment on a Doc, a Slides or a Sheets file: a new one on what `anchor` names, a reply to a thread (a comment's or
 * a suggestion's), or a resolve or reopen. The label is the start of the post itself, so it cannot be saved without
 * the words. The three APIs share the request shapes; only the anchor differs.
 */
export async function commentInFile(
  env: Env,
  viewer: Viewer,
  session: AiSession,
  fileId: string,
  kinds: string[],
  batchUrl: string,
  input: CommentInput,
  anchor: () => Promise<CommentAnchor>,
  fetcher?: Fetch,
): Promise<CommentResult> {
  await indexedFile(env, viewer, fileId, "suggest", kinds);
  const text = input.text?.trim() ?? "";
  if (text.length > 1800) throw new AiRefusal("text is longer than 1,800 characters.");
  if (input.action && !input.reply_to)
    throw new AiRefusal("resolve and reopen need reply_to, the comment's id.");
  if (!input.action && !text) throw new AiRefusal("text is required.");
  if (input.reply_to && input.quote)
    throw new AiRefusal("A reply goes on a thread; give reply_to or quote, not both.");
  const said = input.action ? text || (input.action === "resolve" ? "resolved" : "reopened") : text;
  const content = labelOf(session, input.model, said);
  let request: Record<string, unknown>;
  if (input.reply_to) {
    // A suggestion thread's id starts "suggest."; a comment's does not (Google's own ids).
    const key = input.reply_to.startsWith("suggest.") ? "suggestionId" : "commentId";
    request = {
      addCommentReply: {
        [key]: input.reply_to,
        post: {
          content,
          ...(input.action
            ? { commentAction: input.action === "resolve" ? "RESOLVE" : "REOPEN" }
            : {}),
        },
      },
    };
  } else {
    const at = await anchor();
    request = { insertComment: { content, ...at.fields } };
  }
  const done = await postBatch(env, batchUrl, { requests: [request] }, fetcher);
  if (done.commentUpdateState === "ALL_FAILED_UNKNOWN_REASON")
    throw new AiRefusal("Google did not save the comment.");
  const reply = done.replies?.[0];
  const id = reply?.insertComment?.commentId ?? reply?.addCommentReply?.postId ?? null;
  const mode = input.action || (input.reply_to ? "reply" : "comment");
  const changeId = await recordEdit(env, viewer, session, {
    fileId,
    kind: mode,
    model: input.model,
    reason: text,
    change: { reply_to: input.reply_to ?? null, quote: input.quote ?? null, content },
    googleIds: id ? [id] : [],
    labeled: true,
  });
  return { changeId, id, labeled: true };
}

export function commentInDoc(
  env: Env,
  viewer: Viewer,
  session: AiSession,
  docId: string,
  input: CommentInput,
  fetcher?: Fetch,
): Promise<CommentResult> {
  return commentInFile(
    env,
    viewer,
    session,
    docId,
    [GOOGLE_DOC],
    `${DOCS}/${docId}:batchUpdate`,
    input,
    async () => {
      if (!input.quote) throw new AiRefusal("A new comment needs quote, the words it is about.");
      const doc = await fetchDoc(env, docId, fetcher);
      const at = locate(paragraphsOf(doc), input.quote, tabIdOf(doc, input.tab), "quote");
      return {
        fields: { range: { startIndex: at.start, endIndex: at.end, tabId: at.tabId } },
      };
    },
    fetcher,
  );
}

/** The latest changes AIs made in Docs, newest first, with each Doc's name: the Docs activity page. */
export async function docActivity(env: Env, viewer: Viewer, limit = 100) {
  requireOwner(viewer);
  const rows = await drizzle(env.DB)
    .select({
      id: docEdits.id,
      fileId: docEdits.fileId,
      name: manuscripts.name,
      link: manuscripts.webViewLink,
      client: docEdits.client,
      model: docEdits.model,
      kind: docEdits.kind,
      reason: docEdits.reason,
      googleIds: docEdits.googleIds,
      change: docEdits.change,
      labeled: docEdits.labeled,
      undoneAt: docEdits.undoneAt,
      createdAt: docEdits.createdAt,
    })
    .from(docEdits)
    .leftJoin(manuscripts, eq(manuscripts.fileId, docEdits.fileId))
    .orderBy(desc(docEdits.id))
    .limit(limit)
    .all();
  return rows.map(({ change, googleIds, ...r }) => {
    const edits = JSON.parse(change) as unknown;
    const ids = JSON.parse(googleIds) as string[];
    return { ...r, changes: Array.isArray(edits) ? edits.length : ids.length };
  });
}
