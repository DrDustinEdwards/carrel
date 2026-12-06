// The MCP tools over what Carrel makes in Dustin's Drive: a new Google Doc in "Made in Carrel", and trashing one, or
// the folder. They call drive.server.ts and trash.server.ts, which hold the Owner rule (tools.ts, at its head).

import { AiRefusal } from "~/lib/ai.server";
import { labelOf } from "~/lib/google/docs-edits.server";
import { CARREL_FOLDER, createGoogleDoc } from "~/lib/google/drive.server";
import { trashCarrelFile } from "~/lib/google/trash.server";

import {
  CHANGE_GOOGLE,
  DOC,
  MAX,
  RULE,
  shape,
  str,
  TEXT,
  type Tool,
  WRITE_GOOGLE,
  YES,
} from "./kit";

export const DRIVE_TOOLS: Tool[] = [
  {
    name: "carrel_create_doc",
    title: "Create a Google Doc",
    scope: "write",
    description: `Creates a new Google Doc in Dustin's Drive, in the folder "${CARREL_FOLDER}", on his ask only: from text you give (Markdown: headings, lists, links and emphasis carry over), or as a copy of a Doc in his Manuscripts (copy_of, its id; formatting carries over, suggestions and comments do not). The new Doc joins carrel_list_docs at once, so the other Docs tools reach it, and its Drive description says which AI made it and why. Nothing is shared with anyone. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "The new Doc's name." },
        text: { type: "string", description: "Its content, as Markdown." },
        copy_of: {
          type: "string",
          description: "Instead of text: a Doc's id from carrel_list_docs.",
        },
        reason: { type: "string", description: "One line: what Dustin asked for." },
        model: { type: "string", description: "Your model, if you know it, for the label." },
      },
      required: ["title", "reason"],
      additionalProperties: false,
    },
    annotations: WRITE_GOOGLE,
    outputSchema: shape({ docId: TEXT, title: TEXT, url: TEXT }),
    outside: false,
    run: async (args, ctx) =>
      createGoogleDoc(
        ctx.env,
        ctx.session.viewer,
        {
          title: str(args, "title", { max: MAX.path }),
          text: str(args, "text", { optional: true, max: MAX.source }) || undefined,
          copyOf: str(args, "copy_of", { optional: true, max: MAX.path }) || undefined,
          label: labelOf(
            ctx.session,
            str(args, "model", { optional: true, max: 60 }) || undefined,
            str(args, "reason", { max: MAX.message }),
          ),
        },
        ctx.deps.fetcher,
      ),
  },
  {
    name: "carrel_trash_doc",
    title: "Trash a Google Doc Carrel made",
    scope: "write",
    description: `Moves a Google Doc Carrel made (one in "${CARREL_FOLDER}", from carrel_list_docs) to Dustin's Google Drive trash, or with folder true the "${CARREL_FOLDER}" folder itself and every Doc in it. Only on his ask in this conversation, and only from his own sessions. A Doc of his own, or anything outside that folder, is refused. It leaves carrel_list_docs at once; Drive keeps it in the trash for 30 days, and Carrel emails him where to restore it. The next carrel_create_doc makes a new folder. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        doc: DOC,
        folder: {
          type: "boolean",
          description: `true to trash the "${CARREL_FOLDER}" folder. Never with doc.`,
        },
      },
      additionalProperties: false,
    },
    // Destructive and on the open world: the file leaves Dustin's Drive. Idempotent: a trashed file stays trashed.
    annotations: { ...CHANGE_GOOGLE, idempotentHint: true },
    outputSchema: shape({ trashed: YES, fileId: TEXT, name: TEXT, dustinEmailed: YES }),
    outside: false,
    run: async (args, ctx) => {
      const doc = str(args, "doc", { optional: true, max: MAX.path });
      if (Boolean(doc) === (args.folder === true))
        throw new AiRefusal("Give doc or folder: true, one of them.");
      return trashCarrelFile(
        ctx.env,
        ctx.session,
        doc ? { docId: doc } : { folder: true },
        ctx.deps.fetcher,
      );
    },
  },
];
