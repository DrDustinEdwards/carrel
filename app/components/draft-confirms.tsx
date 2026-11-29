// A person's own leftover draft from before shared editing, on the editor and a book file's page: the banner offering
// it and the two questions asked before it is deleted or put in for everyone, one place so both pages ask the same
// thing (the server refuses both without `confirmed=1`).

import { Banner } from "capsomer/react/banner";
import { Button } from "capsomer/react/button";
import { ConfirmDialog } from "capsomer/react/confirm-dialog";
import { Time } from "capsomer/react/time";

type Props = {
  open: boolean;
  returnTo: HTMLElement | null | undefined;
  perform: () => Promise<void>;
  onClose: () => void;
};

function DropDraftDialog({ open, returnTo, perform, onClose }: Props) {
  return (
    <ConfirmDialog
      open={open}
      title="Delete your own draft?"
      lead="The draft you kept from before shared editing is deleted. This cannot be undone."
      body={[]}
      action="Delete draft"
      returnTo={returnTo}
      perform={perform}
      onClose={onClose}
    />
  );
}

function PutDraftDialog({ open, returnTo, perform, onClose }: Props) {
  return (
    <ConfirmDialog
      open={open}
      title="Put your draft in for everyone?"
      lead="Your draft's text replaces the text everyone here is working on, and changes since the last save are not kept."
      body={[]}
      action="Replace the text"
      returnTo={returnTo}
      perform={perform}
      onClose={onClose}
    />
  );
}

type Asking = {
  props: { returnTo: HTMLElement | null | undefined };
  subject: { kind: string } | null | undefined;
  close: () => void;
};

export function DraftConfirms({
  asking,
  send,
}: {
  asking: Asking;
  send: (intent: string, extra: Record<string, string>) => Promise<unknown>;
}) {
  const ask = (kind: string, intent: string) => ({
    open: asking.subject?.kind === kind,
    returnTo: asking.props.returnTo,
    onClose: asking.close,
    perform: async () => {
      await send(intent, { confirmed: "1" });
    },
  });
  return (
    <>
      <PutDraftDialog {...ask("put-draft", "use-own-draft")} />
      <DropDraftDialog {...ask("drop-draft", "drop-own-draft")} />
    </>
  );
}

export function OwnDraftBanner({
  updatedAt,
  busy,
  ask,
}: {
  updatedAt: string;
  busy: boolean;
  ask: (subject: { kind: "put-draft" | "drop-draft" }, opener: HTMLElement) => void;
}) {
  return (
    <Banner
      tone="info"
      title="You have a draft of your own from before shared editing"
      actions={
        <>
          <Button
            size="sm"
            pending={busy}
            onClick={(event) => ask({ kind: "put-draft" }, event.currentTarget)}
          >
            Put it in for everyone
          </Button>
          <Button
            size="sm"
            variant="quiet"
            pending={busy}
            onClick={(event) => ask({ kind: "drop-draft" }, event.currentTarget)}
          >
            Delete it
          </Button>
        </>
      }
    >
      Saved <Time at={updatedAt} format="exact" />.
    </Banner>
  );
}
