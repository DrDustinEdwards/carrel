// The Google Docs tools that write: change, review, undo and comment. Split from tools.ts; the rules in its header hold here too (no role logic).

import { AiRefusal } from "~/lib/ai.server";
import { writeInDoc } from "~/lib/ai-write.server";
import {
  docHistory,
  reviewInDoc,
  undoInDoc,
  type ReviewAction,
} from "~/lib/google/docs-review.server";
import { changeInFile, commentOnFile } from "~/lib/google/slides-sheets.server";

import {
  ANY,
  CHANGE_GOOGLE,
  DOC,
  ID,
  LIST,
  MAX,
  RULE,
  shape,
  str,
  TEXT,
  type Tool,
  type ToolContext,
  WRITE_GOOGLE,
  YES,
} from "./kit";
import { stringList } from "./tool-helpers";

/** What "Carrel writes it" adds to a Docs answer: which engine did it, with what model, and what it could not place. */
const CARREL_WROTE = { engine: TEXT, model: TEXT, note: TEXT, skipped: LIST, sessionUrl: ANY };

/**
 * "Carrel writes it": Dustin's request (ask) done by Carrel's own engine in the Doc, as a tool's answer: what the API
 * laid in the Doc, or the routine it was handed to.
 */
async function carrelWrites(
  args: Record<string, unknown>,
  ctx: ToolContext,
  job: Parameters<typeof writeInDoc>[3]["job"],
  mode?: "suggest" | "write",
) {
  const ran = await writeInDoc(
    ctx.env,
    ctx.session,
    str(args, "doc", { max: MAX.path }),
    {
      job,
      ask: str(args, "ask", { max: MAX.message }),
      mode,
      tab: str(args, "tab", { optional: true, max: MAX.path }) || undefined,
      heading: str(args, "heading", { optional: true, max: MAX.excerpt }) || undefined,
    },
    ctx.deps.fetcher,
  );
  if (!ran.ok) throw new AiRefusal(ran.error);
  if (ran.engine === "subscription")
    return {
      engine: ran.engine,
      sessionUrl: ran.sessionUrl,
      note: "Handed to Dustin's subscription routine, which does it with these Docs tools; the result shows in the Doc when it finishes.",
    };
  const { ok: _ok, ...rest } = ran;
  return rest;
}

/** The optional fields the Docs write tools take: which tab, which model the AI says it is, and why. */
function docWhere(args: Record<string, unknown>): {
  tab?: string;
  model?: string;
  reason?: string;
} {
  return {
    tab: str(args, "tab", { optional: true, max: MAX.path }) || undefined,
    model: str(args, "model", { optional: true, max: 60 }) || undefined,
    reason: str(args, "reason", { optional: true, max: MAX.message }) || undefined,
  };
}

export const DOC_WRITE_TOOLS: Tool[] = [
  {
    name: "carrel_change_doc",
    title: "Suggest or write changes in a Google Doc, Slides or Sheets file",
    scope: "write",
    description: `On a Slides file: Slides has no suggestions, so use carrel_comment_doc, and change a slide's text only when Dustin asked you in this conversation to change the slides directly: mode "write" with edits as for a Doc (the quote must sit in one text box; tab takes a slide's number); Carrel keeps the text it replaced and emails Dustin, and a locked file refuses it. On a Sheets file: the cells go on a NEW tab Carrel makes, never over Dustin's data: edits are [{tab, range?, values}], tab the new tab's title (a tab he made is refused), range its top-left cell (A1 by default), values rows of cells (text, numbers, true or false; stored as typed, formulas do not run), and Carrel's comment on the tab's first cell says which AI made it. Leave mode out for Sheets. Neither has carrel_undo_doc: delete the new tab, or use Google's version history. For a Google Doc: changes its text. By default the edits go in as SUGGESTIONS that Dustin accepts or rejects in Docs. mode "write" changes his text directly: use it ONLY when Dustin asked you, in this conversation, to write the change directly rather than suggest it; a Doc he locked "suggest only" refuses it. Either you write the edits, or Carrel does: give edits, or give ask instead. Each edit quotes words exactly as carrel_read_doc showed them: {find, replace} swaps them ("" deletes), {insert_after, text} adds after them. A quote must sit in one paragraph and appear once, or the call is refused and says why. With ask (Dustin's request in his words), Carrel's own model writes the edits, with the model and effort Dustin set in Desk, so the result is the same whichever AI he asked; use it when he says "have Carrel write it". Give each edit a one-line reason; Carrel replies on each suggestion in the Doc with which AI made it and why, and records a direct write with the text it replaced and emails Dustin. The answer's undo id takes it back with carrel_undo_doc. Pass model if you know yours. ${RULE} Change only what he asked for.`,
    inputSchema: {
      type: "object",
      properties: {
        doc: DOC,
        edits: {
          type: "array",
          maxItems: 50,
          description:
            "A Doc or Slides file: each is {find, replace, reason?} or {insert_after, text, reason?}. A Sheets file: each is {tab, range?, values}.",
          items: {
            anyOf: [
              {
                type: "object",
                properties: {
                  find: { type: "string" },
                  replace: { type: "string" },
                  reason: { type: "string" },
                  tab: { type: "string" },
                },
                required: ["find", "replace"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: {
                  insert_after: { type: "string" },
                  text: { type: "string" },
                  reason: { type: "string" },
                  tab: { type: "string" },
                },
                required: ["insert_after", "text"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: {
                  tab: { type: "string" },
                  range: { type: "string" },
                  values: {
                    type: "array",
                    items: {
                      type: "array",
                      items: { type: ["string", "number", "boolean"] },
                    },
                  },
                  reason: { type: "string" },
                },
                required: ["tab", "values"],
                additionalProperties: false,
              },
            ],
          },
        },
        reason: {
          type: "string",
          description: "One line on why, used when an edit has no reason of its own.",
        },
        mode: {
          type: "string",
          enum: ["suggest", "write"],
          description:
            "suggest (the default), or write: a direct change, only when Dustin asked for one in this conversation.",
        },
        tab: {
          type: "string",
          description: "A tab's id or title when the Doc has several and a quote could be in two.",
        },
        ask: {
          type: "string",
          description:
            "Instead of edits: Dustin's request in his words, for Carrel's own model to write (\"Carrel writes it\").",
        },
        job: {
          type: "string",
          enum: ["edit", "new"],
          description:
            "With ask: edit (the default) changes his words; new adds new text and changes none of them.",
        },
        heading: {
          type: "string",
          description: "With ask: the exact text of a heading, so Carrel reads that section only.",
        },
        model: { type: "string", description: "Your model, if you know it, for the label." },
      },
      required: ["doc", "reason"],
      additionalProperties: false,
    },
    annotations: CHANGE_GOOGLE,
    outputSchema: shape(
      {},
      {
        mode: TEXT,
        changeId: ID,
        undo: TEXT,
        edits: ID,
        suggestionIds: LIST,
        tabs: LIST,
        labeled: YES,
        labelProblem: TEXT,
        emailed: ANY,
        ...CARREL_WROTE,
      },
    ),
    outside: false,
    run: async (args, ctx) => {
      const mode = str(args, "mode", { optional: true, max: 10 }) || "suggest";
      if (mode !== "suggest" && mode !== "write")
        throw new AiRefusal('mode is "suggest" or "write".');
      const ask = str(args, "ask", { optional: true, max: MAX.message });
      if (ask && args.edits !== undefined) throw new AiRefusal("Give edits or ask, not both.");
      if (ask) {
        const job = str(args, "job", { optional: true, max: 10 }) || "edit";
        if (job !== "edit" && job !== "new") throw new AiRefusal('job is "edit" or "new".');
        return carrelWrites(args, ctx, job === "new" ? "docs-write" : "docs-edit", mode);
      }
      return changeInFile(
        ctx.env,
        ctx.session.viewer,
        ctx.session,
        str(args, "doc", { max: MAX.path }),
        {
          edits: Array.isArray(args.edits) ? args.edits : [],
          mode,
          ...docWhere(args),
          reason: str(args, "reason", { max: MAX.message }),
        },
        ctx.deps.fetcher,
      );
    },
  },
  {
    name: "carrel_review_doc",
    title: "Accept, reject or withdraw suggestions in a Google Doc",
    scope: "write",
    description: `Decides open suggestions in a Google Doc on Dustin's word: accept or reject them, named by id from carrel_read_doc (suggestions) or as every open suggestion one AI made through Carrel (by, the AI's name as its label shows it, such as "Grok Bot"). Accept and reject ONLY when Dustin told you to in this conversation ("accept the second one", "reject all of Grok's"). withdraw takes back your own suggestions, which you may do when Dustin asks you to or when you made one by mistake. Accepting changes his text, so a Doc he locked "suggest only" refuses it. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        doc: DOC,
        action: { type: "string", enum: ["accept", "reject", "withdraw"] },
        suggestions: {
          type: "array",
          maxItems: 100,
          items: { type: "string" },
          description: "Suggestion ids from carrel_read_doc.",
        },
        by: {
          type: "string",
          description: "Instead of ids: every open suggestion this AI made through Carrel.",
        },
        reason: { type: "string", description: "One line: what Dustin asked for." },
        model: { type: "string" },
      },
      required: ["doc", "action"],
      additionalProperties: false,
    },
    annotations: CHANGE_GOOGLE,
    outputSchema: shape({ changeId: ID, action: TEXT, suggestionIds: LIST }),
    outside: false,
    run: async (args, ctx) => {
      const action = str(args, "action", { max: 10 });
      if (!["accept", "reject", "withdraw"].includes(action))
        throw new AiRefusal("action is accept, reject or withdraw.");
      return reviewInDoc(
        ctx.env,
        ctx.session.viewer,
        ctx.session,
        str(args, "doc", { max: MAX.path }),
        {
          action: action as ReviewAction,
          suggestions:
            args.suggestions === undefined
              ? undefined
              : stringList(args, "suggestions", 100, MAX.path),
          by: str(args, "by", { optional: true, max: 60 }) || undefined,
          ...docWhere(args),
        },
        ctx.deps.fetcher,
      );
    },
  },
  {
    name: "carrel_undo_doc",
    title: "List or take back Carrel's changes in a Google Doc",
    scope: "write",
    description: `Without change: lists what AIs changed in a Google Doc through Carrel, newest first, each with its undo id (12), which AI, why, and whether it was taken back. With change: takes that one back. A suggestion is withdrawn (whatever is still open), a comment is deleted, and a direct write puts the old text back if the written text still stands as written; if it moved or was edited, nothing changes and the answer says what it was. Undo only when Dustin asked for it in this conversation. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        doc: DOC,
        change: {
          type: "string",
          description: "The undo id, such as 12. Leave out to list.",
        },
        reason: { type: "string" },
        model: { type: "string" },
      },
      required: ["doc"],
      additionalProperties: false,
    },
    annotations: CHANGE_GOOGLE,
    outputSchema: shape(
      {},
      {
        changes: LIST,
        mode: TEXT,
        changeId: ID,
        undo: TEXT,
        undone: LIST,
        edits: ID,
        emailed: ANY,
      },
    ),
    outside: false,
    run: async (args, ctx) => {
      const doc = str(args, "doc", { max: MAX.path });
      const change = str(args, "change", { optional: true, max: 20 });
      if (!change) return { changes: await docHistory(ctx.env, ctx.session.viewer, doc) };
      return undoInDoc(
        ctx.env,
        ctx.session.viewer,
        ctx.session,
        doc,
        { change, ...docWhere(args) },
        ctx.deps.fetcher,
      );
    },
  },
  {
    name: "carrel_comment_doc",
    title: "Comment in a Google Doc, Slides or Sheets file",
    scope: "write",
    description: `In a Slides file a new comment goes on quoted text in one text box (quote, text) or on a whole slide (tab, its number, with text); in a Sheets file on a cell (cell such as B2 or Sheet1!B2, text); replies and resolve work the same in all three. In a Google Doc: a new comment on quoted words (quote, text), a reply to a comment or suggestion thread (reply_to, text), or resolve or reopen a comment (reply_to, action). Or give ask alone (Dustin's request in his words, such as "review the methods for clarity"): Carrel's own model reviews the Doc and comments, with the model and effort Dustin set in Desk, so the result is the same whichever AI he asked. The comment starts with which AI wrote it, so Dustin sees it in Docs. A quote must sit in one paragraph and appear once. No assignee: assigning emails someone, which stays his. Pass model if you know yours. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        doc: DOC,
        text: { type: "string", description: "The comment or reply, up to 1,800 characters." },
        quote: {
          type: "string",
          description: "For a new comment: the words it is about, exactly as read.",
        },
        reply_to: {
          type: "string",
          description:
            "For a reply, resolve or reopen: the comment's or suggestion's id from carrel_read_doc.",
        },
        action: { type: "string", enum: ["resolve", "reopen"] },
        ask: {
          type: "string",
          description:
            "Alone: Dustin's request for a review, for Carrel's own model to answer with comments.",
        },
        tab: { type: "string", description: "A Doc's tab, or a Slides file's slide number." },
        cell: {
          type: "string",
          description: "For a new comment in a Sheets file: the cell, such as B2 or Sheet1!B2.",
        },
        heading: {
          type: "string",
          description:
            "With ask: the exact text of a heading, so Carrel reviews that section only.",
        },
        model: { type: "string" },
      },
      required: ["doc"],
      additionalProperties: false,
    },
    annotations: WRITE_GOOGLE,
    outputSchema: shape(
      {},
      { changeId: ID, labeled: YES, id: ANY, comments: LIST, ...CARREL_WROTE },
    ),
    outside: false,
    run: async (args, ctx) => {
      const ask = str(args, "ask", { optional: true, max: MAX.message });
      if (ask) {
        if (["text", "quote", "reply_to", "action"].some((k) => args[k] !== undefined))
          throw new AiRefusal("ask goes alone: Carrel writes the comments.");
        return carrelWrites(args, ctx, "docs-review");
      }
      return commentOnFile(
        ctx.env,
        ctx.session.viewer,
        ctx.session,
        str(args, "doc", { max: MAX.path }),
        {
          cell: str(args, "cell", { optional: true, max: 120 }) || undefined,
          text: str(args, "text", { optional: true, max: 1800 }),
          quote: str(args, "quote", { optional: true, max: MAX.excerpt }) || undefined,
          reply_to: str(args, "reply_to", { optional: true, max: MAX.path }) || undefined,
          action: str(args, "action", { optional: true, max: 10 }) as "resolve" | "reopen" | "",
          ...docWhere(args),
        },
        ctx.deps.fetcher,
      );
    },
  },
];
