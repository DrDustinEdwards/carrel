// The MCP tools over posts (design section 5, "MCP tools"). Each calls the functions the buttons do
// (content.server.ts, projects.server.ts, index.server.ts) or the AI rules on top of them (ai.server.ts), so a role
// that cannot do something in the browser cannot do it here. Each tool's description carries the rule that AI never
// rewrites Dustin's prose unasked. The books tools call books.server.ts as the book pages do.
//
// The ruling of 2026-10-10 (capsid/rulings/mcp-2026-10-10.md) sets the shape around them: names
// prefixed carrel_, all four annotation hints on every tool, a cursor on the one list that can run
// long, a declared scope on every tool (a write needs carrel.write), a notice on every answer that
// carries text from outside Carrel, and the call log's rows for every call (server.ts, site-runtime's
// invokeTool).
//
// NO ROLE LOGIC HERE. A tool names the project and the action it needs and calls down; the function
// it calls decides whether this person may, and refuses. Asking "is this the Owner, a reviewer, an
// editor" in this file would be a second place for the rules to live, and the first time the two

import { aiDraftSocialPost, AiRefusal } from "~/lib/ai.server";

import { BOOK_TOOLS } from "./book-tools";
import { PUBLISH_TOOLS } from "./publish-tools";
import {
  ADD_HERE,
  ID,
  type JsonSchema,
  MAX,
  project,
  PROJECT,
  RULE,
  shape,
  str,
  TEXT,
  type Tool,
  YES,
} from "./kit";
import { POST_TOOLS } from "./tools-posts";
import { CHECK_TOOLS } from "./tools-checks";
import { MEDIA_TOOLS } from "./tools-media";
import { MENTION_TOOLS } from "./tools-mentions";
import { DOC_READ_TOOLS } from "./tools-docs-read";
import { DOC_WRITE_TOOLS } from "./tools-docs-write";

/** The outputSchema a client sees: an answer carrying outside text also carries the notice. */
export function outputSchemaOf(tool: Tool): JsonSchema {
  const { properties, required = [] } = tool.outputSchema;
  return tool.outside
    ? {
        type: "object",
        properties: { notice: TEXT, ...properties },
        required: ["notice", ...required],
      }
    : tool.outputSchema;
}

export const TOOLS: Tool[] = [
  ...POST_TOOLS,
  ...CHECK_TOOLS,
  ...PUBLISH_TOOLS,
  ...MEDIA_TOOLS,
  ...MENTION_TOOLS,
  ...BOOK_TOOLS,
  ...DOC_READ_TOOLS,
  ...DOC_WRITE_TOOLS,
  {
    name: "carrel_draft_social_post",
    title: "Draft a social post (Owner only)",
    scope: "write",
    description: `Stores a drafted social post for one account and one piece, for Carrel to lint and send when the piece is live (or now, if it already is). Name the event id Carrel gave you, or the account key, project and item. It never posts anything itself, and there is no reply. Only Dustin's own sessions may draft posts. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        event_id: {
          type: "integer",
          description: "The event id from the routine's list of waiting items.",
        },
        account: {
          type: "string",
          description: "The account key, such as example-bluesky, when there is no event id.",
        },
        project: PROJECT,
        item: { type: "string", description: "The piece's id in that project." },
        text: {
          type: "string",
          description: "The post, in the account's voice, announcing the piece and linking it.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    // A newer draft for the same piece replaces the waiting one, and nothing is sent from here: Carrel's
    // queue sends it later, under the account's own switch.
    annotations: ADD_HERE,
    outputSchema: shape({ stored: YES, postId: ID, next: TEXT }),
    outside: false,
    run: async (args, ctx) => {
      const text = str(args, "text", { max: 2000 });
      const eventId = args.event_id;
      let result;
      if (eventId !== undefined) {
        if (typeof eventId !== "number" || !Number.isInteger(eventId))
          throw new AiRefusal("event_id must be a whole number.");
        result = await aiDraftSocialPost(ctx.env.DB, ctx.session, { eventId, text });
      } else {
        const p = await project(ctx, args, "read");
        result = await aiDraftSocialPost(ctx.env.DB, ctx.session, {
          accountKey: str(args, "account", { max: 80 }),
          projectId: p.id,
          itemId: str(args, "item", { max: MAX.path }),
          text,
        });
      }
      return {
        stored: true,
        postId: result.postId,
        next: "Carrel lints it and, by the account's switch, queues it or holds it for Dustin's approval once the piece is live.",
      };
    },
  },
];
