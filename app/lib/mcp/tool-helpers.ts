// Helpers more than one group of MCP tools uses: the page cursor, list and source checks, and the voice pack.

import { AiRefusal } from "~/lib/ai.server";
import { buildVoicePack, readVoicePack, type VoicePack } from "~/lib/voice.server";
import type { SiteProject } from "~/lib/projects.server";
import { MAX, type ToolContext } from "./kit";

/** search_items pages: rule 7 asks for 20 to 50 by default. */
export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 100;
/** The most of an exported Doc's text one answer carries, as carrel_read_doc does. */
export const EXPORT_TEXT_LIMIT = 100_000;

export const CURSOR = {
  type: "string",
  maxLength: 500,
  description: "next_cursor from the previous page, to read the page after it.",
};
/** An opaque cursor: the offset of the next page, so a client never builds one itself. */
export function encodeOffsetCursor(offset: number): string {
  return btoa(`o:${offset}`).replace(/=+$/, "");
}

/** A list of strings, each at most `max` characters, at most `limit` of them. */
export function stringList(
  args: Record<string, unknown>,
  key: string,
  limit: number,
  max: number,
): string[] {
  const value = args[key];
  if (
    !Array.isArray(value) ||
    value.length > limit ||
    value.some((v) => typeof v !== "string" || v.length > max)
  ) {
    throw new AiRefusal(`${key} is a list of at most ${limit} strings.`);
  }
  return value as string[];
}

/** The sources a draft drew on: up to twenty texts, together no longer than a post may be. */
export function sourcesOf(args: Record<string, unknown>): string[] {
  const value = args.sources;
  if (value === undefined || value === null)
    throw new AiRefusal(
      "sources is required: the text of each paper or page the draft drew on, or [] when it drew on none.",
    );
  if (!Array.isArray(value) || value.some((s) => typeof s !== "string"))
    throw new AiRefusal("sources must be a list of strings.");
  if (value.length > MAX.sources)
    throw new AiRefusal(`sources holds more than ${MAX.sources} texts.`);
  if (value.reduce((n: number, s: string) => n + s.length, 0) > MAX.source)
    throw new AiRefusal(`sources is longer than ${MAX.source} characters in all.`);
  return value.map((s: string) => s.trim()).filter(Boolean);
}

export const SOURCES = {
  type: "array",
  items: { type: "string" },
  description:
    "The text of each paper or page the draft drew on, one per entry, with its DOI or address in it: an abstract, the passage used, or the whole page. Every name and number in the draft must be in one of them or in Dustin's own writing; the scan flags any that is not. [] when the draft drew on nothing, and the scan then asks for them.",
};

/** The project's voice pack, built the first time a session asks. */
export async function packFor(ctx: ToolContext, p: SiteProject): Promise<VoicePack> {
  const pack = await readVoicePack(ctx.env.DB, p);
  return pack.builtAt ? pack : buildVoicePack(ctx.env, p, ctx.deps.fetcher);
}
