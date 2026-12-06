// The book file's confirmations: discard, dismiss a flag, bring in a Google Doc, and use an AI draft as the working copy.

import { useFetcher } from "react-router";

import { ConfirmDialog, type useConfirmAction } from "capsomer/react/confirm-dialog";
import { DraftConfirms } from "~/components/draft-confirms";
import type { ActionResult } from "~/lib/book-file/page-actions.server";
import type { BookFileData } from "~/lib/book-file/page.server";

export type Ask = {
  kind: "discard" | "drop-draft" | "put-draft" | "dismiss" | "use-ai" | "bring-doc";
  id?: number;
};

export function BookFileDialogs({
  data,
  asking,
  writer,
  docs,
  send,
  chosen,
}: {
  data: BookFileData;
  asking: ReturnType<typeof useConfirmAction<Ask>>;
  writer: ReturnType<typeof useFetcher<ActionResult>>;
  docs: ReturnType<typeof useFetcher<ActionResult>>;
  send: (intent: string, extra?: Record<string, string>) => Promise<unknown>;
  chosen: string;
}) {
  return (
    <>
      <DraftConfirms asking={asking} send={send} />
      <ConfirmDialog
        {...asking.props}
        open={asking.subject?.kind === "discard"}
        title="Discard the unsaved changes?"
        lead="The text goes back to Git's version for everyone working on it, and every change since the last save is lost, suggestions too. This cannot be undone."
        body={[]}
        action="Discard unsaved changes"
        perform={async () => {
          await send("discard", { confirmed: "1" });
        }}
      />
      <ConfirmDialog
        {...asking.props}
        open={asking.subject?.kind === "dismiss"}
        title="Dismiss this flag?"
        lead="A dismissed flag no longer holds export, and it cannot be reopened."
        body={
          asking.subject?.id !== undefined
            ? [data.findings.find((f) => f.id === asking.subject?.id)?.message ?? ""]
            : []
        }
        action="Dismiss flag"
        perform={async () => {
          if (asking.subject?.id !== undefined)
            await writer.submit(
              {
                intent: "dismiss",
                finding: String(asking.subject.id),
                confirmed: "1",
              },
              { method: "post" },
            );
        }}
      />
      <ConfirmDialog
        {...asking.props}
        open={asking.subject?.kind === "bring-doc"}
        title="Bring in the Doc?"
        lead="Its text replaces the text everyone here is working on, with Google's open suggestions and comments as Carrel's, which you then edit and save as usual. Changes since the last save are not kept, and comments from an earlier bring-in are replaced."
        body={[data.docs?.find((d) => d.id === chosen)?.name ?? ""]}
        action="Replace the text"
        perform={async () => {
          await docs.submit(
            { intent: "bring-in-doc", doc: chosen, confirmed: "1" },
            { method: "post" },
          );
        }}
      />
      <ConfirmDialog
        {...asking.props}
        open={asking.subject?.kind === "use-ai"}
        title="Use the AI draft as the working copy?"
        lead="Its text replaces the text everyone here is working on, which you then edit and save as usual. Changes since the last save are not kept."
        body={[]}
        action="Replace the text"
        perform={async () => {
          if (asking.subject?.id !== undefined)
            await writer.submit(
              {
                intent: "use-ai-draft",
                draft: String(asking.subject.id),
                confirmed: "1",
              },
              { method: "post" },
            );
        }}
      />
    </>
  );
}
