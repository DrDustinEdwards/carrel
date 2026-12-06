// Making a change in a Google Doc: a suggestion, a comment or a direct write, then the record of a write and the email about it
// (each write, a daily summary, or off). Planning the edits is docs-edits.server.ts; deciding on them afterward is docs-review.server.ts.

import { logEvent } from "@dustinedwards/site-runtime/log";
import { and, eq, gte, inArray, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { aiSettings, docEdits, manuscripts } from "~/db/schema";
import { AiRefusal, emailDustin, type AiSession } from "~/lib/ai.server";
import { carrelOrigin } from "~/lib/mcp/server";
import { requireOwner, type Viewer } from "~/lib/people.server";
import {
  BEFORE_LIMIT,
  CONTEXT,
  fetchDoc,
  indexed,
  paraText,
  paragraphsOf,
  type Fetch,
} from "./docs.server";
import {
  batch,
  labelOf,
  planEdits,
  recordEdit,
  requestsOf,
  tabIdOf,
  type EditAsked,
  type Planned,
} from "./docs-edits.server";

/** An edit or comment Carrel's own engine wrote that could not be placed, and why. */
export type Skipped = { quote: string; why: string };

export type SuggestResult = {
  mode: "suggest";
  changeId: number;
  /** Give this to carrel_undo_doc to take the change back. */
  undo: string;
  suggestionIds: string[];
  edits: number;
  /** The label is on every suggestion in the Doc. When false, `labelProblem` says why; the change itself is in. */
  labeled: boolean;
  labelProblem?: string;
};

export type WriteResult = {
  mode: "write";
  changeId: number;
  undo: string;
  edits: number;
  /** Whether Dustin was emailed now; "daily" or "off" by his Docs email setting. */
  emailed: boolean | "daily" | "off";
};

/**
 * Changes a Doc's text: as suggestions, each labeled with the AI and the reason, or, when the call asks for it, a
 * direct write. A direct write is the Owner's own ask, refused on a Doc locked "suggest only"; it keeps the text it
 * replaced and the Doc's text before it, and emails Dustin by his Docs email setting.
 */
export async function changeInDoc(
  env: Env,
  viewer: Viewer,
  session: AiSession,
  docId: string,
  input: {
    edits: EditAsked[];
    reason: string;
    tab?: string;
    model?: string;
    mode?: "suggest" | "write";
    /**
     * Leave out an edit whose quote is not found, instead of refusing them all: for Carrel's own engine, whose quotes
     * nobody can correct before it runs. What was left out comes back in `skipped`.
     */
    skipUnfound?: boolean;
  },
  fetcher?: Fetch,
): Promise<(SuggestResult | WriteResult) & { skipped?: Skipped[] }> {
  const write = input.mode === "write";
  const row = await indexed(env, viewer, docId, write ? "write" : "suggest");
  const doc = await fetchDoc(env, docId, fetcher);
  const paras = paragraphsOf(doc);
  const tabId = tabIdOf(doc, input.tab);
  const skipped: Skipped[] = [];
  let edits = input.edits;
  if (input.skipUnfound) {
    edits = edits.filter((edit) => {
      try {
        planEdits(paras, [edit], tabId);
        return true;
      } catch (error) {
        if (!(error instanceof AiRefusal)) throw error;
        skipped.push({ quote: "find" in edit ? edit.find : edit.insert_after, why: error.message });
        return false;
      }
    });
    if (edits.length === 0)
      throw new AiRefusal(
        `None of the edits could be placed: ${skipped.map((s) => s.why).join(" ")}`.slice(0, 1500),
      );
  }
  const planned = planEdits(paras, edits, tabId);
  const extra = skipped.length ? { skipped } : {};
  const { requests, owner } = requestsOf(planned);
  if (write) {
    const touched = new Set(planned.map((p) => p.at.tabId));
    const all = paras.map(paraText).join("\n");
    const beforeText =
      all.length <= BEFORE_LIMIT
        ? all
        : paras
            .filter((p) => touched.has(p.tabId))
            .map(paraText)
            .join("\n")
            .slice(0, BEFORE_LIMIT);
    await batch(
      env,
      docId,
      { requests, writeControl: { requiredRevisionId: doc.revisionId } },
      fetcher,
      { direct: true },
    );
    const written = await writeDone(env, viewer, session, row, {
      model: input.model,
      reason: input.reason,
      edits: planned,
      beforeText,
    });
    return { ...written, ...extra };
  }
  const done = await batch(
    env,
    docId,
    { requests, writeControl: { writeMode: "SUGGEST", requiredRevisionId: doc.revisionId } },
    fetcher,
  );
  const ids = new Set<string>();
  const reasonsOf = new Map<string, Set<string>>();
  (done.suggestionResponses ?? []).forEach((r, i) => {
    for (const id of r.createdSuggestionIds ?? []) {
      ids.add(id);
      const why = planned[owner[i] ?? 0]?.reason.trim();
      const set = reasonsOf.get(id) ?? new Set<string>();
      if (why) set.add(why);
      reasonsOf.set(id, set);
    }
  });
  let labelProblem: string | undefined;
  if (done.commentUpdateState === "ALL_FAILED_UNKNOWN_REASON")
    labelProblem =
      "Google saved the text changes but not their suggestion records, so they may not show as suggestions.";
  else if (ids.size === 0)
    labelProblem = "Google returned no suggestion ids, so nothing could be labeled.";
  else {
    try {
      const labeled = await batch(
        env,
        docId,
        {
          requests: [...ids].map((id) => ({
            addCommentReply: {
              suggestionId: id,
              post: {
                content: labelOf(
                  session,
                  input.model,
                  [...(reasonsOf.get(id) ?? [])].join("; ") || input.reason,
                ),
              },
            },
          })),
        },
        fetcher,
      );
      if (labeled.commentUpdateState === "ALL_FAILED_UNKNOWN_REASON")
        labelProblem = "Google did not save the labels on the suggestions.";
    } catch (error) {
      labelProblem = error instanceof AiRefusal ? error.message : "The labels could not be added.";
    }
  }
  const changeId = await recordEdit(env, viewer, session, {
    fileId: docId,
    kind: "suggest",
    model: input.model,
    reason: input.reason,
    change: planned.map((p) => ({
      tab: p.at.tabId,
      start: p.at.start,
      end: p.at.end,
      remove: p.remove,
      insert: p.insert,
      reason: p.reason,
    })),
    googleIds: [...ids],
    labeled: labelProblem === undefined,
  });
  return {
    mode: "suggest",
    changeId,
    undo: String(changeId),
    suggestionIds: [...ids],
    edits: planned.length,
    labeled: labelProblem === undefined,
    ...(labelProblem ? { labelProblem } : {}),
    ...extra,
  };
}

/** One direct write's edit as kept for undo: the text before and after, and the words on each side. */
export type WrittenEdit = {
  tab: string;
  before: string;
  after: string;
  prefix: string;
  suffix: string;
};

export function writtenOf(p: Planned): WrittenEdit {
  // An insertion keeps its quote as part of the words before it, so undo finds the spot again.
  return p.remove
    ? {
        tab: p.at.tabId,
        before: p.quote,
        after: p.insert,
        prefix: p.at.prefix,
        suffix: p.at.suffix,
      }
    : {
        tab: p.at.tabId,
        before: "",
        after: p.insert,
        prefix: (p.at.prefix + p.quote).slice(-CONTEXT),
        suffix: p.at.suffix,
      };
}

/** Records a direct write (or the undo of one) and emails Dustin about it by his Docs email setting. */
export async function writeDone(
  env: Env,
  viewer: Viewer,
  session: AiSession,
  row: { fileId: string; name: string; webViewLink: string },
  w: {
    model?: string;
    reason: string;
    edits: Planned[] | WrittenEdit[];
    beforeText?: string;
    undoes?: number;
    /** False for a Slides write: Carrel keeps the text it replaced, but only a Doc has an undo. */
    undoable?: boolean;
  },
): Promise<WriteResult> {
  const edits = w.edits.map((e) => ("at" in e ? writtenOf(e) : e));
  const actionId = await recordEdit(env, viewer, session, {
    fileId: row.fileId,
    kind: w.undoes ? "undo" : "write",
    model: w.model,
    reason: w.reason,
    change: edits,
    beforeText: w.beforeText,
    undoes: w.undoes,
  });
  const setting = await readDocsEmail(env.DB);
  let emailed: WriteResult["emailed"] = setting === "each" ? false : setting;
  if (setting === "each") {
    const verb = w.undoes ? "took back a direct write in" : "wrote directly in";
    emailed = await emailWrites(env, [actionId], {
      subject: `Carrel: ${session.client} ${verb} "${row.name}"`,
      text: [
        `${labelOf(session, w.model, w.reason)}`,
        "",
        `${row.name}: ${row.webViewLink}`,
        "",
        ...edits.flatMap((e, i) => [
          `Edit ${i + 1}:`,
          `  before: ${e.before || "(nothing)"}`,
          `  after:  ${e.after || "(deleted)"}`,
        ]),
        "",
        w.undoable === false
          ? `The text it replaced is kept at ${carrelOrigin(env)}/manuscripts/activity, and Google keeps the file's own version history.`
          : `Take it back: ask any AI connected to Carrel to undo ${actionId} in this Doc, or open ${carrelOrigin(env)}/manuscripts/activity.`,
        "",
      ].join("\n"),
    });
  }
  return {
    mode: "write",
    changeId: actionId,
    undo: w.undoable === false ? "" : String(actionId),
    edits: edits.length,
    emailed,
  };
}

/** Sends one email about these doc_edits rows and records on each whether it went. */
async function emailWrites(
  env: Env,
  ids: number[],
  mail: { subject: string; text: string },
): Promise<boolean> {
  const d = drizzle(env.DB);
  const error = await emailDustin(env, mail);
  if (error) {
    logEvent("docs.email-failed", { ids: ids.join(","), error }, { level: "error" });
    await d.update(docEdits).set({ emailError: error }).where(inArray(docEdits.id, ids));
    return false;
  }
  await d
    .update(docEdits)
    .set({ emailedAt: new Date().toISOString() })
    .where(inArray(docEdits.id, ids));
  return true;
}

const DOCS_EMAIL = ["each", "daily", "off"] as const;
export type DocsEmail = (typeof DOCS_EMAIL)[number];

/** The Docs email setting, kept in the AI settings row beside the engine settings. */
export async function readDocsEmail(db: D1Database): Promise<DocsEmail> {
  const row = await drizzle(db).select().from(aiSettings).where(eq(aiSettings.id, 1)).get();
  try {
    const value = row ? (JSON.parse(row.json) as { docsEmail?: unknown }).docsEmail : undefined;
    return DOCS_EMAIL.includes(value as DocsEmail) ? (value as DocsEmail) : "each";
  } catch {
    return "each";
  }
}

export async function saveDocsEmail(db: D1Database, viewer: Viewer, value: string): Promise<void> {
  requireOwner(viewer);
  if (!DOCS_EMAIL.includes(value as DocsEmail)) throw new Response("Bad request", { status: 400 });
  const row = await drizzle(db).select().from(aiSettings).where(eq(aiSettings.id, 1)).get();
  let saved: Record<string, unknown> = {};
  try {
    saved = row ? (JSON.parse(row.json) as Record<string, unknown>) : {};
  } catch {
    /* an unreadable row starts over, as readAiSettings does */
  }
  const json = JSON.stringify({ ...saved, docsEmail: value });
  await drizzle(db)
    .insert(aiSettings)
    .values({ id: 1, json })
    .onConflictDoUpdate({ target: aiSettings.id, set: { json } });
}

/**
 * The nightly summary when the setting is "daily": one email listing the direct writes of the last two days that no
 * email has covered. Nothing to say sends nothing.
 */
export async function emailDocsDigest(env: Env, now = new Date()): Promise<{ sent: number }> {
  if ((await readDocsEmail(env.DB)) !== "daily") return { sent: 0 };
  const since = new Date(now.getTime() - 2 * 86_400_000).toISOString();
  const rows = await drizzle(env.DB)
    .select({
      id: docEdits.id,
      client: docEdits.client,
      kind: docEdits.kind,
      reason: docEdits.reason,
      createdAt: docEdits.createdAt,
      name: manuscripts.name,
      link: manuscripts.webViewLink,
    })
    .from(docEdits)
    .leftJoin(manuscripts, eq(manuscripts.fileId, docEdits.fileId))
    .where(
      and(
        inArray(docEdits.kind, ["write", "undo"]),
        isNull(docEdits.emailedAt),
        gte(docEdits.createdAt, since),
      ),
    )
    .orderBy(docEdits.id)
    .all();
  if (rows.length === 0) return { sent: 0 };
  await emailWrites(
    env,
    rows.map((r) => r.id),
    {
      subject: `Carrel: ${rows.length} direct write${rows.length === 1 ? "" : "s"} in your Google Docs`,
      text: [
        ...rows.map(
          (r) =>
            `${r.id} ${r.createdAt.slice(0, 16).replace("T", " ")} UTC: ${r.client} ${r.kind === "undo" ? "took back a write" : "wrote"} in ${r.name ?? "a Doc"}: ${r.reason}${r.link ? ` (${r.link})` : ""}`,
        ),
        "",
        `Take one back: ask any AI connected to Carrel to undo it by its id, or open ${carrelOrigin(env)}/manuscripts/activity.`,
        "",
      ].join("\n"),
    },
  );
  return { sent: rows.length };
}
