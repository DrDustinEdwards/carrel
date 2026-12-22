// The MCP tools that publish, unpublish and rename a post, on Dustin's instruction in the conversation. They call
// ai-publish.server.ts, which writes through Desk's own writeToSite, and hold no role logic (tools.ts, at its head).

import { AiRefusal } from "~/lib/ai.server";
import { aiPublish, aiPublishTranscript, aiRename, aiUnpublish } from "~/lib/ai-publish.server";

import {
  ANY,
  ITEM,
  MAX,
  project,
  PROJECT,
  RULE,
  shape,
  str,
  type Tool,
  WRITE_SITE,
  YES,
} from "./kit";

export const PUBLISH_TOOLS: Tool[] = [
  {
    name: "carrel_publish_item",
    title: "Publish a post (Owner only)",
    scope: "write",
    description: `Publishes a post on Dustin's instruction in this conversation: asking for a change on the live site is that instruction. Without ai_draft_id it publishes the post as it stands on the site at expected_version. With ai_draft_id it publishes that AI draft's text, which must be one your own sessions saved with carrel_save_draft from expected_version; Dustin's own working draft in Carrel is left as it is. With transcript_draft_id instead it puts that transcript draft live as the episode's transcript, which must be one your own sessions saved with carrel_save_transcript from the transcript the site holds now, while the post is at expected_version; the post's text and version stay, and the transcript it replaced is kept as a transcript draft that puts it back. It goes live at once, a post's first publication included, so call it only after Dustin has approved this publish in the conversation. Only Dustin's own sessions may publish; a shared person's or a reviewer's never can. It is refused while any flag on the post is open. The site keeps every earlier version. Carrel records "published by <this client> on <the person>'s instruction" and emails him links to unpublish and to restore an earlier version. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        item: ITEM,
        expected_version: {
          type: "string",
          description:
            "The site's version of the post, from carrel_read_item, so an older version is never published by mistake.",
        },
        // A string of digits: a client holding the tool list from before ai_draft_id existed sends it as text.
        ai_draft_id: {
          type: "string",
          pattern: "^[1-9][0-9]*$",
          description:
            "The aiDraftId carrel_save_draft returned, as digits, to publish that draft's text. Leave out to publish the site's text as it stands.",
        },
        transcript_draft_id: {
          type: "string",
          pattern: "^[1-9][0-9]*$",
          description:
            "The transcriptDraftId carrel_save_transcript returned, as digits, to put that transcript live. Never with ai_draft_id.",
        },
      },
      required: ["project", "item", "expected_version"],
      additionalProperties: false,
    },
    // Destructive: the live page is replaced for every reader of the site, so a client should confirm
    // first. Idempotent: the same version published twice is one publish. Open world: the public site.
    annotations: { ...WRITE_SITE, destructiveHint: true },
    outputSchema: shape(
      { published: YES },
      {
        version: ANY,
        changeId: ANY,
        dustinEmailed: ANY,
      },
    ),
    outside: false,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      if (args.transcript_draft_id !== undefined) {
        const raw = String(args.transcript_draft_id);
        if (args.ai_draft_id !== undefined)
          throw new AiRefusal("Send ai_draft_id or transcript_draft_id, not both.");
        if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw)))
          throw new AiRefusal("transcript_draft_id is the number carrel_save_transcript returned.");
        const published = await aiPublishTranscript(
          ctx.env,
          p,
          ctx.session,
          str(args, "item"),
          str(args, "expected_version", { max: MAX.path }),
          Number(raw),
          { fetcher: ctx.deps.fetcher, carrelOrigin: ctx.deps.carrelOrigin },
        );
        return {
          published: true,
          changeId: published.changeId,
          dustinEmailed: published.emailed,
        };
      }
      const raw = args.ai_draft_id;
      const draftId = raw === undefined ? undefined : Number(raw);
      if (
        draftId !== undefined &&
        (!/^[1-9][0-9]*$/.test(String(raw)) || !Number.isSafeInteger(draftId))
      )
        throw new AiRefusal("ai_draft_id is the number carrel_save_draft returned.");
      const result = await aiPublish(
        ctx.env,
        p,
        ctx.session,
        str(args, "item"),
        str(args, "expected_version", { max: MAX.path }),
        {
          fetcher: ctx.deps.fetcher,
          carrelOrigin: ctx.deps.carrelOrigin,
          aiDraftId: draftId,
        },
      );
      if (!result.ok) throw new AiRefusal(result.message);
      return {
        published: true,
        version: result.version,
        changeId: result.changeId,
        dustinEmailed: result.emailed,
      };
    },
  },
  {
    name: "carrel_unpublish_item",
    title: "Unpublish a post (Owner only)",
    scope: "write",
    description: `Takes a live post off the site and returns it to draft, as Desk's Unpublish does, on Dustin's instruction in this conversation; call it only after he has asked for it. Only Dustin's own sessions may unpublish. Open flags do not stop it. The post's text and every earlier version are kept, so carrel_publish_item puts it back. Carrel records "unpublished by <this client> on <the person>'s instruction" and emails him a link to publish it again. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        item: ITEM,
        expected_version: {
          type: "string",
          description:
            "The site's version of the post, from carrel_read_item, so a post that changed since you read it is not taken down unseen.",
        },
      },
      required: ["project", "item", "expected_version"],
      additionalProperties: false,
    },
    // Destructive and on the open world: the page leaves the public site for every reader. Idempotent: a draft stays a draft.
    annotations: { ...WRITE_SITE, destructiveHint: true },
    outputSchema: shape({ unpublished: YES }, { version: ANY, changeId: ANY, dustinEmailed: ANY }),
    outside: false,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      const result = await aiUnpublish(
        ctx.env,
        p,
        ctx.session,
        str(args, "item"),
        str(args, "expected_version", { max: MAX.path }),
        { fetcher: ctx.deps.fetcher, carrelOrigin: ctx.deps.carrelOrigin },
      );
      if (!result.ok) throw new AiRefusal(result.message);
      return {
        unpublished: true,
        version: result.version,
        changeId: result.changeId,
        dustinEmailed: result.emailed,
      };
    },
  },
  {
    name: "carrel_rename_item",
    title: "Rename a post (Owner only)",
    scope: "write",
    description: `Moves a post to a new address, as Desk's Rename does, on Dustin's instruction in this conversation; call it only after he has asked for it. Only Dustin's own sessions may rename. If the post was ever live, the site redirects its old address to the new one. Its text, status, history, AI drafts and flags go with it. It is refused where the site cannot rename, the new id is taken, or the post has unsaved changes in Carrel. Renaming it back undoes it. Carrel records "renamed by <this client> on <the person>'s instruction" and emails him. ${RULE}`,
    inputSchema: {
      type: "object",
      properties: {
        project: PROJECT,
        item: ITEM,
        new_id: {
          type: "string",
          description:
            "The post's new id, which is the last part of its new address: lower case letters and digits joined by single hyphens.",
        },
        expected_version: {
          type: "string",
          description:
            "The site's version of the post, from carrel_read_item, so a post that changed since you read it is not moved unseen.",
        },
      },
      required: ["project", "item", "new_id", "expected_version"],
      additionalProperties: false,
    },
    // Destructive and on the open world: a live page's public address changes. Not idempotent: the old id is gone after.
    annotations: { ...WRITE_SITE, destructiveHint: true, idempotentHint: false },
    outputSchema: shape(
      { renamed: YES },
      { item: ANY, version: ANY, path: ANY, changeId: ANY, dustinEmailed: ANY },
    ),
    outside: false,
    run: async (args, ctx) => {
      const p = await project(ctx, args, "read");
      const { emailed, ...renamed } = await aiRename(
        ctx.env,
        p,
        ctx.session,
        str(args, "item"),
        str(args, "new_id"),
        str(args, "expected_version", { max: MAX.path }),
        { fetcher: ctx.deps.fetcher, carrelOrigin: ctx.deps.carrelOrigin },
      );
      return { renamed: true, ...renamed, dustinEmailed: emailed };
    },
  },
];
