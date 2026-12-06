// The editor page's action: discard, save, schedule, publish, unpublish, merge, flags, Google Docs. The loader is page.server.ts.

import { dismissFinding } from "~/lib/ai.server";
import {
  discardDraft,
  mayPublishItem,
  readDoc,
  readOwnDraft,
  writeToSite,
  type WriteOutcome,
} from "~/lib/content.server";
import { getEnv, getViewer } from "~/lib/context";
import { choicesOf, merged, type MergePick as Pick } from "capsomer/behavior/draft-compare";
import { sha256Hex } from "@dustinedwards/site-runtime/encoding";
import { importFromDocs, sendToDocs } from "~/lib/google/send-docs.server";
import { GoogleNotConnected } from "~/lib/google/service-account.server";
import { requireSiteProject } from "~/lib/projects.server";
import { requireCan } from "~/lib/people.server";
import {
  mergeRoom,
  rebaseRoom,
  replaceRoom,
  roomText,
  roomVersion,
  saveRoom,
} from "~/lib/rooms.server";
import { confirmationRequired, confirmationSatisfied } from "@dustinedwards/site-runtime/confirm";
import { readForm } from "~/lib/form.server";
import type { RouterContextProvider } from "react-router";
import { mergeOf } from "~/lib/editor/page.server";

export type ActionResult =
  | { intent: "discard"; discarded: true }
  | { intent: "publish"; needsConfirm: true }
  | { intent: "dismiss-flag"; dismissed: number }
  | { intent: "merge"; ok: boolean; message: string }
  | { intent: "write"; outcome: WriteOutcome }
  | { intent: "google"; ok: boolean; message: string; url?: string; imported?: boolean };

export async function runEditorAction({
  params,
  request,
  context,
}: {
  params: { project: string; item: string };
  request: Request;
  context: Readonly<RouterContextProvider>;
}): Promise<ActionResult> {
  const env = getEnv(context);
  const viewer = getViewer(context);
  const project = await requireSiteProject(env.DB, viewer, params.project, "read");
  const itemId = params.item;
  const form = await readForm(request);
  const intent = String(form.get("intent") ?? "");
  // Every write sends the room's text at that moment, checked against the room's version.
  const fromRoom = (
    write: (source: string, expectedVersion: string | null) => Promise<WriteOutcome>,
  ) => saveRoom(env, project, viewer, itemId, write);
  const onSiteVersion = (version: string | null) => {
    if (!version) throw new Response("Save the post to the site first.", { status: 400 });
    return version;
  };
  /** A write with no text, then the room takes the site's new version if nothing else changed. */
  const withoutText = async (action: "unschedule" | "unpublish") => {
    const version = await roomVersion(env, project, itemId);
    if (!version)
      throw new Response(
        action === "unpublish"
          ? "Only a post on the site can be unpublished."
          : "Only a post on the site has a schedule.",
        { status: 400 },
      );
    const outcome = await writeToSite(env, project, viewer, itemId, {
      action,
      expectedVersion: version,
    });
    const now = outcome.ok ? await readDoc(env, project, itemId) : null;
    if (now) await rebaseRoom(env, project, itemId, { version: now.version, source: now.source });
    return outcome;
  };

  switch (intent) {
    case "discard": {
      if (!confirmationSatisfied(form)) throw confirmationRequired();
      // Everyone in the room goes back to the site's text.
      const current = await readDoc(env, project, itemId);
      if (!current)
        throw new Response("Only a post on the site has a version to go back to.", { status: 400 });
      await replaceRoom(env, project, viewer, itemId, {
        markdown: current.source,
        version: current.version,
      });
      return { intent, discarded: true };
    }
    case "use-own-draft": {
      if (!confirmationSatisfied(form)) throw confirmationRequired();
      // The person's own draft from before live editing, put in the room for everyone.
      const own = await readOwnDraft(env.DB, project, viewer, itemId);
      if (!own) throw new Response("That draft is gone.", { status: 404 });
      await replaceRoom(env, project, viewer, itemId, {
        markdown: own.source,
        version: (await roomVersion(env, project, itemId)) ?? own.baseVersion,
        unsaved: true,
      });
      await discardDraft(env.DB, project, viewer, itemId);
      return { intent: "discard", discarded: true };
    }
    case "merge": {
      // The picks are applied to the merge as it stands now, read again, never to text the browser sends.
      requireCan(project, "edit");
      let picks: Pick[];
      try {
        picks = JSON.parse(String(form.get("picks") ?? "")) as Pick[];
      } catch {
        throw new Response("Bad request", { status: 400 });
      }
      if (
        !Array.isArray(picks) ||
        !picks.every((p) => p === "mine" || p === "theirs" || p === "both")
      )
        throw new Response("Bad request", { status: 400 });
      const room = await roomText(env, project, itemId);
      const site = await readDoc(env, project, itemId);
      if (!site)
        throw new Response("Only a post on the site has a copy to merge with.", { status: 400 });
      const now = await mergeOf(env, project, itemId, room, site);
      const moved = {
        intent,
        ok: false,
        message:
          "The text changed while you were merging, so the merge is shown again with the newest text.",
      } as const;
      if (
        now.from !== form.get("from") ||
        now.fromVersion !== form.get("fromVersion") ||
        now.siteVersion !== form.get("siteVersion") ||
        choicesOf(now.plan).length !== picks.length
      )
        return moved;
      const done = await mergeRoom(env, project, viewer, itemId, {
        from: room,
        site,
        merged: merged(now.plan, picks),
      });
      return done
        ? { intent, ok: true, message: "Merged for everyone. Save to send it to the site." }
        : moved;
    }
    case "drop-own-draft":
      if (!confirmationSatisfied(form)) throw confirmationRequired();
      await discardDraft(env.DB, project, viewer, itemId);
      return { intent: "discard", discarded: true };
    case "dismiss-flag": {
      if (!confirmationSatisfied(form)) throw confirmationRequired();
      const id = Number(form.get("flag"));
      if (!Number.isInteger(id)) throw new Response("Bad request", { status: 400 });
      await dismissFinding(env.DB, project, viewer, id, itemId);
      return { intent, dismissed: id };
    }
    case "send-to-docs":
    case "import-from-docs": {
      if (intent === "import-from-docs") {
        if (!confirmationSatisfied(form)) throw confirmationRequired();
      }
      try {
        if (intent === "send-to-docs") {
          const sent = await sendToDocs(env, project, viewer, itemId);
          return sent.ok
            ? { intent: "google", ok: true, message: "Sent to Google Docs.", url: sent.url }
            : { intent: "google", ok: false, message: sent.message };
        }
        const imported = await importFromDocs(env, project, viewer, itemId);
        return imported.ok
          ? {
              intent: "google",
              ok: true,
              imported: true,
              message: `Imported ${imported.words} words from Google Docs as your draft.`,
            }
          : { intent: "google", ok: false, message: imported.message };
      } catch (error) {
        if (error instanceof GoogleNotConnected)
          return { intent: "google", ok: false, message: error.detail };
        throw error;
      }
    }
    case "save":
      return {
        intent: "write",
        outcome: await fromRoom((source, expectedVersion) =>
          writeToSite(env, project, viewer, itemId, { action: "save", source, expectedVersion }),
        ),
      };
    case "publish": {
      // Refused before the ceremony, so a person who may not publish is never asked to confirm.
      if (!(await mayPublishItem(env.DB, project, viewer, itemId)))
        throw new Response("Forbidden", { status: 403 });
      if (!(await roomVersion(env, project, itemId)))
        throw new Response("Save the post to the site before publishing it.", { status: 400 });
      const current = await readDoc(env, project, itemId);
      // The site's ceremony, kept: a post that has never been public is published only on a second, explicit ask.
      if (current && !current.publishedAt && form.get("confirm") !== "first-publish")
        return { intent, needsConfirm: true };
      // The text the publisher was shown when they opened Publish, as a hash: anyone typing in the room after that is
      // not published under their name unseen.
      const shown = form.get("shown");
      return {
        intent: "write",
        outcome: await fromRoom(async (source, expectedVersion) =>
          typeof shown === "string" && shown !== (await sha256Hex(source))
            ? {
                ok: false,
                reason: "refused",
                message:
                  "Someone changed the text after you opened Publish, so nothing was published. Read it again, then publish.",
              }
            : writeToSite(env, project, viewer, itemId, {
                action: "publish",
                source,
                expectedVersion: onSiteVersion(expectedVersion),
              }),
        ),
      };
    }
    case "schedule": {
      const publishAt = String(form.get("publishAt") ?? "");
      if (!(await roomVersion(env, project, itemId)) || Number.isNaN(Date.parse(publishAt)))
        throw new Response("A schedule needs a saved post and a time.", { status: 400 });
      return {
        intent: "write",
        outcome: await fromRoom((source, expectedVersion) =>
          writeToSite(env, project, viewer, itemId, {
            action: "schedule",
            source,
            expectedVersion: onSiteVersion(expectedVersion),
            publishAt: new Date(publishAt).toISOString(),
          }),
        ),
      };
    }
    case "unschedule":
    case "unpublish":
      return { intent: "write", outcome: await withoutText(intent) };
    default:
      throw new Response("Bad request", { status: 400 });
  }
}
