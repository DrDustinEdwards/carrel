// The checks tools: the voice brief, the post-text check, previews, checks and findings. Split from tools.ts; the rules in its header hold here too (no role logic).

import { SiteApiError } from "@dustinedwards/site-api/client";
import { AiRefusal, itemFindings } from "~/lib/ai.server";
import { readDoc, readDraft } from "~/lib/content.server";
import { briefOf, checkAgainstPack } from "~/lib/voice.server";
import { seoOf } from "~/lib/seo.server";
import { siteClient, SiteNotConnected } from "~/lib/sites.server";

import {
  ANY,
  flag,
  FLAGGED,
  ID,
  ITEM,
  LIST,
  MAX,
  project,
  PROJECT,
  READ,
  RULE,
  SET_HERE,
  shape,
  str,
  TEXT,
  type Tool,
} from "./kit";
import { SOURCES, packFor, sourcesOf } from "./tool-helpers";

/** The most preview HTML a tool returns; a post's page is far smaller. */
const PREVIEW_LIMIT = 200_000;

export const CHECK_TOOLS: Tool[] = [
  {
    name: "carrel_voice_brief",
    title: "Read the voice brief",
    scope: "read",
    description: `What to read before drafting a post for this project, so the draft reads like Dustin and not like a model: a few writing rules, Dustin's own guide, and excerpts of his own writing (what he pasted in Carrel, or his published posts while there is none; from says which), among them one of his long sentences and one of his short ones. Read the guide and the excerpts and write from them. After drafting, run carrel_check_post_text and fix only the spans it names. Built the first time it is asked for. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: { project: PROJECT },
      required: ["project"],
      additionalProperties: false,
    },
    // Reads the site's published posts the first time; it stores what it measured, which changes nothing anyone wrote.
    annotations: READ,
    outputSchema: shape(
      { rules: TEXT, guide: TEXT, excerpts: LIST },
      { from: ANY, pieces: ANY, builtAt: ANY },
    ),
    outside: true,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      return briefOf(await packFor(ctx, p));
    },
  },
  {
    name: "carrel_check_post_text",
    title: "Check a post's text",
    scope: "read",
    description: `Scans the given post text against Dustin's own excerpts, without saving anything: a sentence well past his long ones, a run of sentences all the same length, a model's filler, a model's word his writing never uses, a joiner dash, a paragraph with nothing specific in it, a definition as the opening, a wrap-up as the ending, a stinger, a "So"/"And"/"But" opener, a bold lead-in, "X, not Y" or a question to the reader he doesn't write, a question to the reader at the end, the passive voice, a run copied from his writing, and any name or number found in neither the sources nor his writing. Each finding names its line and words, and the instruction says how to fix them: edit only those spans in place and leave every other sentence as it is. Beside the scan, seo holds the search and sharing checks (a search title over about 60 characters or empty, a description missing, over about 155 or under 50, an image with no alt text, no card image) and preview, how the post will show as a search result and a link card (title, description, image URL, canonical URL). The scan flags; Dustin decides. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        source: {
          type: "string",
          description: "The whole post, in the site's Markdown with its frontmatter.",
        },
        sources: SOURCES,
        item: {
          type: "string",
          description:
            "The post's id, when it has one, so the preview carries its address on the site.",
        },
      },
      required: ["project", "source", "sources"],
      additionalProperties: false,
    },
    // Checks the text given, and saves or records nothing.
    annotations: READ,
    outputSchema: shape({ findings: LIST }, { instruction: ANY, seo: ANY }),
    outside: false,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      const source = str(args, "source", { max: MAX.source });
      const scan = checkAgainstPack(await packFor(ctx, p), source, sourcesOf(args));
      return {
        ...scan,
        seo: await seoOf(
          ctx.env,
          p,
          source,
          { id: str(args, "item", { optional: true, max: MAX.path }) || null },
          ctx.deps.fetcher,
        ),
      };
    },
  },
  {
    name: "carrel_preview_item",
    title: "Preview a post",
    scope: "read",
    description: `The site's own rendering of a post, as HTML: the given source, or else Dustin's working draft, or else the site's text. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        item: ITEM,
        source: { type: "string", description: "Markdown to render instead of the saved text." },
      },
      required: ["project", "item"],
      additionalProperties: false,
    },
    // The site renders it and keeps nothing: read-only, though the call reaches the site.
    annotations: READ,
    outputSchema: shape({ html: TEXT }),
    outside: true,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      const item = str(args, "item");
      const source =
        str(args, "source", { optional: true, max: MAX.source }) ||
        (await readDraft(ctx.env.DB, p, ctx.session.viewer, item))?.source ||
        (await readDoc(ctx.env, p, item, ctx.deps.fetcher))?.source;
      if (!source) throw new AiRefusal("There is nothing to preview yet.");
      const html = await siteClient(ctx.env, p.site, ctx.deps.fetcher).preview({
        id: item,
        source,
      });
      return {
        html:
          html.length > PREVIEW_LIMIT
            ? `${html.slice(0, PREVIEW_LIMIT)}\n<!-- truncated -->`
            : html,
      };
    },
  },
  {
    name: "carrel_get_checks",
    title: "Get a post's flags",
    scope: "read",
    description: `The flags on a post from checks and reviewers, open and dismissed, and seo: the search and sharing checks on Dustin's working draft (or the site's text) with a preview of the post as a search result and a link card. An open flag holds publish until Dustin fixes the text or dismisses it; the search and sharing checks only flag. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: { project: PROJECT, item: ITEM },
      required: ["project", "item"],
      additionalProperties: false,
    },
    annotations: READ,
    outputSchema: shape({ open: ID, flags: LIST }, { seo: ANY }),
    outside: true,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      const item = str(args, "item");
      const [flags, draft] = await Promise.all([
        itemFindings(ctx.env.DB, p, item),
        readDraft(ctx.env.DB, p, ctx.session.viewer, item),
      ]);
      // A site that does not answer leaves the flags to answer with, checked against the draft alone.
      const doc = await readDoc(ctx.env, p, item, ctx.deps.fetcher).catch((error: unknown) => {
        if (error instanceof SiteNotConnected || error instanceof SiteApiError) return null;
        throw error;
      });
      const source = draft?.source ?? doc?.source;
      const seo = source
        ? await seoOf(
            ctx.env,
            p,
            source,
            { id: item, ...(doc ? { kind: doc.kind, path: doc.path } : {}) },
            ctx.deps.fetcher,
          )
        : null;
      return { open: flags.filter((f) => f.status === "open").length, flags, seo };
    },
  },
  {
    name: "carrel_add_finding",
    title: "Flag a problem",
    scope: "write",
    description: `Flags a problem in a post for Dustin: a factual claim with no source, a continuity slip, a sentence that says something other than it means. A flag is a question for him, never a decision; quote the words it concerns. Reviewers flag, they never write text. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        item: ITEM,
        message: { type: "string", description: "What the problem is, in a sentence or two." },
        excerpt: {
          type: "string",
          description: "The words in the post the flag is about, quoted exactly.",
        },
      },
      required: ["project", "item", "message"],
      additionalProperties: false,
    },
    // The same flag twice is one flag (alreadyFlagged).
    annotations: SET_HERE,
    outputSchema: FLAGGED,
    outside: false,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      return flag(ctx, args, p, str(args, "item"));
    },
  },
];
