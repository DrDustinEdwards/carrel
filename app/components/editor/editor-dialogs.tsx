// The editor's confirmations: publish, discard, import from Google Docs, dismiss a flag, save to a live post with an update
// waiting, cancel the update, and schedule. Each opens from the screen's `asking` state and acts through its `send`.

import type { MutableRefObject } from "react";
import { useFetcher } from "react-router";

import { exact, parse } from "capsomer/behavior/time";
import { ConfirmDialog, type useConfirmAction } from "capsomer/react/confirm-dialog";
import { useHydrated } from "capsomer/react/hooks";
import { useMessage } from "capsomer/react/message";
import { ScheduleDialog } from "capsomer/react/schedule-dialog";
import { DraftConfirms } from "~/components/draft-confirms";
import { sha256Hex } from "@dustinedwards/site-runtime/encoding";
import { errorMessage } from "@dustinedwards/site-runtime/log";
import type { ActionResult } from "~/routes/editor.action";
import type { EditorData } from "~/lib/editor/page.server";
import { kindNoun } from "~/lib/kind-words";

/** What the screen can be asking the person to confirm. */
export type Ask = {
  kind:
    | "discard"
    | "drop-draft"
    | "put-draft"
    | "import"
    | "schedule"
    | "dismiss"
    | "save-live"
    | "unschedule"
    | "publish";
  flag?: number;
};

export function EditorDialogs({
  data,
  asking,
  writer,
  send,
  writeThrough,
  shownAtPublish,
}: {
  data: EditorData;
  asking: ReturnType<typeof useConfirmAction<Ask>>;
  writer: ReturnType<typeof useFetcher<ActionResult>>;
  send: (intent: string, extra?: Record<string, string>) => Promise<unknown>;
  writeThrough: (intent: string, extra?: Record<string, string>) => Promise<void>;
  shownAtPublish: MutableRefObject<string>;
}) {
  const { say } = useMessage();
  // A time in a string prop is in UTC until hydrated, as Capsomer's Time draws one.
  const hydrated = useHydrated();
  const exactTime = (iso: string) => exact(parse(iso), hydrated ? undefined : "UTC");
  // Scheduling on a live post schedules an update; the live post stays until then.
  const scheduleUpdate = data.status === "published";
  const pendingAt = data.pendingUpdate?.publishAt ?? null;
  // A confirm that sends one intent and has nothing to hand back.
  const sends = (intent: string, extra?: Record<string, string>) => async () => {
    await send(intent, extra);
  };
  return (
    <>
      <DraftConfirms asking={asking} send={send} />
      <ConfirmDialog
        {...asking.props}
        open={asking.subject?.kind === "publish"}
        title={`Publish to ${data.project.site}?`}
        lead={
          data.everPublished
            ? "The post goes public at once."
            : "Publishing for the first time cannot be taken back quietly: it goes public at once."
        }
        body={[
          data.editors.length > 0
            ? `Edited since the last publish by ${data.editors.join(", ")}.`
            : "No one has edited it since the last publish.",
        ]}
        action={`Publish to ${data.project.site}`}
        perform={async () => {
          try {
            await writeThrough("publish", {
              confirm: "first-publish",
              shown: await sha256Hex(shownAtPublish.current),
            });
            say(`Published to ${data.project.site}.`);
          } catch (error) {
            say(`Could not publish: ${errorMessage(error)}`);
          }
        }}
      />
      <ConfirmDialog
        {...asking.props}
        open={asking.subject?.kind === "discard"}
        title="Discard the unsaved changes?"
        lead="The text goes back to the site's version for everyone working on it, and every change since the last save is lost, suggestions too. This cannot be undone."
        body={[]}
        action="Discard unsaved changes"
        perform={sends("discard", { confirmed: "1" })}
      />
      <ConfirmDialog
        {...asking.props}
        open={asking.subject?.kind === "import"}
        title="Import from Google Docs?"
        lead="The Doc's text replaces your working draft. This cannot be undone."
        body={[]}
        action="Import and replace"
        perform={sends("import-from-docs", { confirmed: "1" })}
      />
      <ConfirmDialog
        {...asking.props}
        open={asking.subject?.kind === "dismiss"}
        title="Dismiss this flag?"
        lead="A dismissed flag no longer holds publish, and it cannot be reopened."
        body={
          asking.subject?.flag !== undefined
            ? [data.flags.find((f) => f.id === asking.subject?.flag)?.message ?? ""]
            : []
        }
        action="Dismiss flag"
        perform={async () => {
          if (asking.subject?.flag !== undefined)
            await writer.submit(
              { intent: "dismiss-flag", flag: String(asking.subject.flag), confirmed: "1" },
              { method: "post" },
            );
        }}
      />
      <ConfirmDialog
        {...asking.props}
        open={asking.subject?.kind === "save-live"}
        title="Change the live post now?"
        lead={
          data.pendingUpdate
            ? `Your save changes the live ${kindNoun(data.kind)} at once. The update scheduled for ${exactTime(data.pendingUpdate.publishAt)} still waits, and its own text replaces the live one then, without this change. To keep this change, replace the scheduled update with it.`
            : ""
        }
        body={[]}
        action="Save to the live post"
        perform={sends("save")}
      />
      <ConfirmDialog
        {...asking.props}
        open={asking.subject?.kind === "unschedule"}
        title="Cancel the scheduled update?"
        lead={
          data.pendingUpdate
            ? `The live ${kindNoun(data.kind)} stays as it is, and the update's text is dropped from the site. This cannot be undone.`
            : ""
        }
        body={[]}
        action="Cancel the update"
        cancelLabel="Keep the update"
        perform={sends("unschedule")}
      />
      <ScheduleDialog
        returnTo={asking.props.returnTo}
        onClose={asking.close}
        open={asking.subject?.kind === "schedule"}
        title={
          scheduleUpdate
            ? pendingAt
              ? "Replace the scheduled update"
              : `Schedule an update to this ${kindNoun(data.kind)}`
            : `Schedule this ${kindNoun(data.kind)}`
        }
        description={
          scheduleUpdate
            ? `The live ${kindNoun(data.kind)} stays as it is. Carrel sends the text in the editor to the site at the time you choose${pendingAt ? ", in place of the update scheduled now" : ""}. You can cancel it before then.`
            : undefined
        }
        confirm={
          scheduleUpdate ? (pendingAt ? "Replace the update" : "Schedule update") : "Schedule"
        }
        current={pendingAt}
        onSchedule={async (publishAt) => {
          await send("schedule", { publishAt });
        }}
      />
    </>
  );
}
