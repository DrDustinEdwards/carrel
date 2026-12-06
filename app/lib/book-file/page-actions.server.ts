// The book file page's action: save, discard, check, flags, AI drafts, and the Google Doc bring-in and send. The loader is page.server.ts.

import {
  bookRepo,
  checkDraft,
  indexedFile,
  requireBookFile,
  saveBookFile,
  type BookWrite,
} from "~/lib/books.server";
import { AiRefusal, dismissFinding, readAiDraft } from "~/lib/ai.server";
import { bringInDoc, sendToDoc } from "~/lib/google/book-docs.server";
import { ServiceAccountRefused } from "~/lib/google/service-account.server";
import { discardDraft, readOwnDraft } from "~/lib/content.server";
import { getEnv, getViewer } from "~/lib/context";
import type { Finding } from "~/lib/novels/checks";
import { parseFile } from "~/lib/novels/frontmatter";
import { countProseWords } from "~/lib/novels/layout";
import { replaceRoom, roomVersion, saveRoom } from "~/lib/rooms.server";
import { addUntyped, clearUntyped, untypedField } from "~/lib/writing.server";
import { confirmationRequired, confirmationSatisfied } from "@dustinedwards/site-runtime/confirm";
import { readForm } from "~/lib/form.server";
import { normalizeNewlines } from "@drdustinedwards/site-helpers/text";
import type { RouterContextProvider } from "react-router";

function refusalOf(error: unknown): string {
  if (error instanceof AiRefusal || error instanceof ServiceAccountRefused) return error.message;
  throw error;
}

export type ActionResult =
  | { intent: "discard"; discarded: true }
  | { intent: "check"; findings: Finding[] }
  | { intent: "dismiss"; dismissed: number }
  | { intent: "use-ai-draft"; used: number }
  | { intent: "save"; outcome: BookWrite }
  | {
      intent: "bring-in-doc";
      brought?: Awaited<ReturnType<typeof bringInDoc>>;
      refused?: string;
    }
  | {
      intent: "send-to-doc";
      sent?: Awaited<ReturnType<typeof sendToDoc>>;
      refused?: string;
    };

export async function runBookFileAction({
  params,
  request,
  context,
}: {
  params: { project?: string; "*"?: string };
  request: Request;
  context: Readonly<RouterContextProvider>;
}): Promise<ActionResult> {
  const env = getEnv(context);
  const viewer = getViewer(context);
  const { project, path } = await requireBookFile(env.DB, viewer, params, "read");
  const form = await readForm(request);
  const intent = String(form.get("intent") ?? "");
  const source = normalizeNewlines(String(form.get("source") ?? ""));

  switch (intent) {
    case "discard": {
      if (!confirmationSatisfied(form)) throw confirmationRequired();
      // Everyone in the room goes back to Git's text.
      const { repo } = bookRepo(env);
      const git = repo ? await repo.read(`${project.book}/${path}`).catch(() => null) : null;
      const file = git ?? (await indexedFile(env.DB, project, path));
      if (!file)
        throw new Response("Only a file in Git has a version to go back to.", {
          status: 400,
        });
      await replaceRoom(env, project, viewer, path, {
        markdown: file.source,
        version: file.sha,
      });
      await clearUntyped(env.DB, project.id, viewer.id, path);
      return { intent, discarded: true };
    }
    case "use-own-draft": {
      if (!confirmationSatisfied(form)) throw confirmationRequired();
      const own = await readOwnDraft(env.DB, project, viewer, path);
      if (!own) throw new Response("That draft is gone.", { status: 404 });
      await replaceRoom(env, project, viewer, path, {
        markdown: own.source,
        version: (await roomVersion(env, project, path)) ?? own.baseVersion,
        unsaved: true,
      });
      await discardDraft(env.DB, project, viewer, path);
      return { intent: "discard", discarded: true };
    }
    case "drop-own-draft":
      if (!confirmationSatisfied(form)) throw confirmationRequired();
      await discardDraft(env.DB, project, viewer, path);
      return { intent: "discard", discarded: true };
    case "check":
      return {
        intent,
        findings: await checkDraft(env.DB, project, path, source),
      };
    case "dismiss": {
      if (!confirmationSatisfied(form)) throw confirmationRequired();
      const id = Number(form.get("finding"));
      if (!Number.isInteger(id)) throw new Response("Bad request", { status: 400 });
      await dismissFinding(env.DB, project, viewer, id);
      return { intent, dismissed: id };
    }
    case "use-ai-draft": {
      if (!confirmationSatisfied(form)) throw confirmationRequired();
      // The person's decision: the AI draft's text becomes the working copy in the room, to edit and save.
      const id = Number(form.get("draft"));
      if (!Number.isInteger(id)) throw new Response("Bad request", { status: 400 });
      const ai = await readAiDraft(env.DB, project, viewer, path, id);
      await replaceRoom(env, project, viewer, path, {
        markdown: ai.source,
        version: (await roomVersion(env, project, path)) ?? ai.baseVersion,
        unsaved: true,
      });
      // The AI's words were not typed, so they never count toward the day (ruling 6).
      await addUntyped(
        env.DB,
        project.id,
        viewer.id,
        path,
        countProseWords(parseFile(ai.source).body),
      );
      return { intent, used: id };
    }
    case "bring-in-doc": {
      if (!confirmationSatisfied(form)) throw confirmationRequired();
      const doc = String(form.get("doc") ?? "");
      if (!doc) throw new Response("Bad request", { status: 400 });
      try {
        const brought = await bringInDoc(env, project, viewer, path, doc);
        // The Doc's words came in, not typed here, so they never count toward the day (ruling 6).
        await addUntyped(env.DB, project.id, viewer.id, path, countProseWords(brought.text));
        return { intent, brought };
      } catch (error) {
        return { intent, refused: refusalOf(error) };
      }
    }
    case "send-to-doc":
      try {
        return { intent, sent: await sendToDoc(env, project, { viewer, client: "Desk" }, path) };
      } catch (error) {
        return { intent, refused: refusalOf(error) };
      }
    case "save": {
      const { repo, detail } = bookRepo(env);
      if (!repo)
        return {
          intent,
          outcome: {
            ok: false,
            reason: "failed",
            message: `${detail} The text is kept here in Carrel.`,
          },
        };
      const untyped = untypedField(form.get("untyped"));
      return {
        intent,
        outcome: await saveRoom(env, project, viewer, path, (text, expectedVersion, others) =>
          saveBookFile(env.DB, repo, project, viewer, path, {
            source: text,
            expectedVersion,
            untyped,
            shared: others,
          }),
        ),
      };
    }
    default:
      throw new Response("Bad request", { status: 400 });
  }
}

/** A check writes nothing the page shows, so the page has nothing to reload and Git is not asked. */
