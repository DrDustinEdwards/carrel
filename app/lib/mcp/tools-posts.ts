// The posts tools: projects, items, drafts and transcripts. Split from tools.ts; the rules in its header hold here too (no role logic).

import {
  decodeOffsetCursor,
  encodeOffsetCursor,
} from "@dustinedwards/site-runtime/admin-mcp-kit";
import { logEvent } from "@dustinedwards/site-runtime/log";

import { AiRefusal, itemFindings, listAiDrafts, saveAiDraft } from "~/lib/ai.server";
import { readDoc, readDraft } from "~/lib/content.server";
import { keyMomentProblems } from "~/lib/transcript";
import { searchItemsPage } from "~/lib/index.server";
import { visibleProjects } from "~/lib/people.server";
import { checkAgainstPack } from "~/lib/voice.server";
import { seoOf } from "~/lib/seo.server";
import { listTranscriptDrafts, saveTranscriptDraft } from "~/lib/transcripts.server";

import {
  ADD_HERE,
  ANY,
  ID,
  ITEM,
  LIST,
  MAX,
  project,
  PROJECT,
  READ,
  RULE,
  shape,
  str,
  TEXT,
  type Tool,
  YES,
} from "./kit";
import {
  PAGE_DEFAULT,
  PAGE_MAX,
  SOURCES,
  packFor,
  sourcesOf,
} from "./tool-helpers";

/** The offset a cursor from this tool names; the kit's cursor is opaque, so a client never builds one itself. */
function offsetFrom(cursor: string): number {
  const offset = decodeOffsetCursor(cursor);
  if (offset === null)
    throw new AiRefusal(
      "cursor is not one this tool gave. Leave it out to start from the first page.",
    );
  return offset;
}

const SAVED_WHERE = "Beside Dustin's draft in Carrel's editor, under AI drafts.";

export const POST_TOOLS: Tool[] = [
  {
    name: "carrel_list_projects",
    title: "List projects",
    scope: "read",
    description: `The projects this person can see, with their role on each. ${RULE}`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ,
    outputSchema: shape({ projects: LIST }),
    outside: false,
    run: async (_args, ctx) => ({
      projects: await visibleProjects(ctx.env.DB, ctx.session.viewer),
    }),
  },
  {
    name: "carrel_search_items",
    title: "Search posts",
    scope: "read",
    description: `Lists a site's posts from Carrel's index, newest change first, optionally searched by words in the title or text and filtered by status or kind. ${PAGE_DEFAULT} to a page by default; when has_more is true, pass next_cursor as cursor for the next page. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        q: { type: "string", description: "Words to search for." },
        status: { type: "string", enum: ["draft", "scheduled", "published"] },
        kind: { type: "string" },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: PAGE_MAX,
          description: `How many posts to a page, ${PAGE_DEFAULT} if left out.`,
        },
        cursor: {
          type: "string",
          description: "next_cursor from the previous page, to read the page after it.",
        },
      },
      required: ["project"],
      additionalProperties: false,
    },
    annotations: READ,
    outputSchema: shape({ items: LIST, has_more: YES, next_cursor: { type: ["string", "null"] } }),
    outside: true,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      const status = str(args, "status", { optional: true });
      if (status && !["draft", "scheduled", "published"].includes(status))
        throw new AiRefusal("status is draft, scheduled or published.");
      const limit = args.limit ?? PAGE_DEFAULT;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX)
        throw new AiRefusal(`limit is a whole number from 1 to ${PAGE_MAX}.`);
      const cursor = str(args, "cursor", { optional: true, max: 40 });
      const offset = cursor ? offsetFrom(cursor) : 0;
      const page = await searchItemsPage(
        ctx.env.DB,
        p.id,
        {
          q: str(args, "q", { optional: true, max: 200 }) || undefined,
          status: (status || undefined) as "draft" | "scheduled" | "published" | undefined,
          kind: str(args, "kind", { optional: true, max: 50 }) || undefined,
        },
        { offset, limit },
      );
      return {
        items: page.items,
        has_more: page.hasMore,
        next_cursor: page.hasMore ? encodeOffsetCursor(offset + page.items.length) : null,
      };
    },
  },
  {
    name: "carrel_read_item",
    title: "Read a post",
    scope: "read",
    description: `Reads a post as the site holds it (its Markdown source and version, and an episode's transcript with its transcriptVersion), with Dustin's own working draft if he has one, the AI drafts and transcript drafts saved beside it, and its flags. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: { project: PROJECT, item: ITEM },
      required: ["project", "item"],
      additionalProperties: false,
    },
    annotations: READ,
    outputSchema: shape(
      { aiDrafts: LIST, transcriptDrafts: LIST, flags: LIST },
      { site: ANY, dustinsDraft: ANY },
    ),
    outside: true,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      const item = str(args, "item");
      const [doc, draft, aiDrafts, transcriptDrafts, flags] = await Promise.all([
        readDoc(ctx.env, p, item, ctx.deps.fetcher),
        readDraft(ctx.env.DB, p, ctx.session.viewer, item),
        listAiDrafts(ctx.env.DB, p, ctx.session.viewer, item),
        listTranscriptDrafts(ctx.env.DB, p, ctx.session.viewer, item),
        itemFindings(ctx.env.DB, p, item),
      ]);
      if (!doc && !draft)
        throw new AiRefusal(`There is no post ${item} on the site and no draft of it in Carrel.`);
      return { site: doc, dustinsDraft: draft, aiDrafts, transcriptDrafts, flags };
    },
  },
  {
    name: "carrel_save_draft",
    title: "Save an AI draft",
    scope: "write",
    description: `Saves a draft of a post written by you, as a new AI draft beside Dustin's own. It never replaces his draft or the site's text by being saved. It goes live only through carrel_publish_item with its ai_draft_id, when Dustin asked for the change to be live, and then only once he presses Publish in Carrel; otherwise he reads it in Carrel and decides whether to use it. Before writing, read carrel_voice_brief: read the guide and the excerpts, and write from them. Then run carrel_check_post_text and fix only the spans it names, as its instruction says, leaving every other sentence as it is. Pass the same sources here: they are saved with the draft for Dustin to check, and the answer carries the same scan on what was saved, with the search and sharing checks. ${RULE} Save a draft only when he asked for one.`,
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        item: ITEM,
        source: {
          type: "string",
          description: "The whole post, in the site's Markdown with its frontmatter.",
        },
        note: {
          type: "string",
          description: "One line for Dustin on what this draft changes and why.",
        },
        sources: SOURCES,
      },
      required: ["project", "item", "source", "sources"],
      additionalProperties: false,
    },
    annotations: ADD_HERE,
    outputSchema: shape(
      { saved: YES, aiDraftId: ID, where: TEXT },
      {
        checks: { type: "object" },
        basedOnVersion: ANY,
        seo: ANY,
        timing: ANY,
        checksProblem: TEXT,
      },
    ),
    outside: false,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      const source = str(args, "source", { max: MAX.source });
      const sources = sourcesOf(args);
      const saved = await saveAiDraft(
        ctx.env,
        p,
        ctx.session,
        str(args, "item"),
        { source, note: str(args, "note", { optional: true, max: MAX.note }), sources },
        ctx.deps.fetcher,
      );
      // The draft is stored. A check that cannot run (the site or the voice pack did not answer) is said beside it, not
      // a failure of the save: a client told the save failed would retry it and store the same draft twice.
      try {
        const checks = checkAgainstPack(await packFor(ctx, p), source, sources);
        const seo = await seoOf(ctx.env, p, source, { id: str(args, "item") }, ctx.deps.fetcher);
        const doc = await readDoc(ctx.env, p, str(args, "item"), ctx.deps.fetcher).catch(
          () => null,
        );
        const timing = doc?.transcript ? keyMomentProblems(source, doc.transcript) : [];
        return {
          saved: true,
          aiDraftId: saved.id,
          basedOnVersion: saved.baseVersion,
          where: SAVED_WHERE,
          checks,
          seo,
          ...(timing.length ? { timing } : {}),
        };
      } catch (error) {
        logEvent("mcp.save-draft-checks-failed", { error: String(error) }, { level: "warn" });
        return {
          saved: true,
          aiDraftId: saved.id,
          basedOnVersion: saved.baseVersion,
          where: SAVED_WHERE,
          checksProblem:
            "The draft is saved, but its checks could not run (the site or the voice sample did not answer). Run carrel_check_post_text on the same text; do not save it again.",
        };
      }
    },
  },
  {
    name: "carrel_save_transcript",
    title: "Save a transcript draft",
    scope: "write",
    description: `Saves a corrected transcript of an episode as a draft beside the site's, for a machine-made transcript that misheard names and terms ("Wheel's disease" for Weil's disease). Send either edits, each find replaced everywhere it occurs in the site's transcript (a find that is not there is refused), or the whole WebVTT. Fix the words only: keep every cue and its timing, since chapters and key moments point at them. It never changes the site by being saved. It goes live only through carrel_publish_item with its transcript_draft_id, when Dustin asked for the change to be live, and then only once he presses Publish in Carrel. The answer lists each cue whose words changed, and how many cues were added, removed or retimed. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        item: ITEM,
        edits: {
          type: "array",
          maxItems: MAX.edits,
          items: {
            type: "object",
            properties: {
              find: {
                type: "string",
                minLength: 1,
                description: "Text exactly as the site's transcript has it.",
              },
              replace: { type: "string", description: "What it becomes." },
            },
            required: ["find", "replace"],
            additionalProperties: false,
          },
          description:
            "Changes to the site's transcript as it stands, applied in order. Use these for word fixes. Leave out when sending transcript.",
        },
        transcript: {
          type: "string",
          description:
            "The whole transcript in WebVTT, starting WEBVTT. Leave out when sending edits.",
        },
        note: {
          type: "string",
          description:
            "One line for Dustin on what this draft fixes and how each spelling was checked.",
        },
      },
      required: ["project", "item"],
      additionalProperties: false,
    },
    annotations: ADD_HERE,
    outputSchema: shape(
      { saved: YES, transcriptDraftId: ID, where: TEXT, changes: { type: "object" } },
      { basedOnTranscriptVersion: ANY, replaced: LIST },
    ),
    outside: true,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      const raw = args.edits;
      let edits: { find: string; replace: string }[] | undefined;
      if (raw !== undefined) {
        if (
          !Array.isArray(raw) ||
          raw.length === 0 ||
          raw.length > MAX.edits ||
          raw.some(
            (e) =>
              !e ||
              typeof e !== "object" ||
              typeof (e as { find?: unknown }).find !== "string" ||
              typeof (e as { replace?: unknown }).replace !== "string" ||
              Object.keys(e).some((k) => k !== "find" && k !== "replace"),
          )
        )
          throw new AiRefusal(
            `edits is a list of 1 to ${MAX.edits} { find, replace } pairs of text.`,
          );
        edits = raw as { find: string; replace: string }[];
        if (edits.reduce((n, e) => n + e.find.length + e.replace.length, 0) > MAX.transcript)
          throw new AiRefusal(`edits are longer than ${MAX.transcript} characters in all.`);
      }
      const transcript =
        str(args, "transcript", { optional: true, max: MAX.transcript }) || undefined;
      const saved = await saveTranscriptDraft(
        ctx.env,
        p,
        ctx.session,
        str(args, "item"),
        { transcript, edits, note: str(args, "note", { optional: true, max: MAX.note }) },
        ctx.deps.fetcher,
      );
      return {
        saved: true,
        transcriptDraftId: saved.id,
        basedOnTranscriptVersion: saved.baseTranscriptVersion,
        ...(saved.replaced ? { replaced: saved.replaced } : {}),
        changes: saved.changes,
        where: "Beside the site's transcript in Carrel's editor, under Transcript drafts.",
      };
    },
  },
];
