// The "This draft" panel at the head of the editor's inspector: where the draft stands, the save, schedule and discard buttons, and
// the Google Docs send and import.

import { Alert, Banner } from "capsomer/react/banner";
import { Button } from "capsomer/react/button";
import { Panel } from "capsomer/react/panel";
import type { EditorData } from "~/lib/editor/page.server";

export function DraftPanel({
  data,
  saveState,
  failure,
  google,
  onSite,
  maySave,
  busy,
  saveLabel,
  unsaved,
  saveToSite,
  send,
  ask,
}: {
  data: EditorData;
  saveState: string;
  failure: { message: string } | null;
  google: { ok: boolean; message: string; url?: string } | null;
  onSite: boolean;
  maySave: boolean;
  busy: boolean;
  /** The save button's own label, when the post's status has one. */
  saveLabel: string | null;
  unsaved: boolean;
  saveToSite: (opener: HTMLElement | null) => void;
  send: (intent: string) => Promise<unknown>;
  ask: (kind: "schedule" | "discard" | "import", opener: HTMLElement | null) => void;
}) {
  if (!data.canEdit) return null;
  return (
    <Panel title="This draft">
      <div className="cap-stack" data-gap="4">
        <p role="status" className="app-savestate">
          {saveState}
        </p>
        {failure ? <Alert tone="crit">{failure.message}</Alert> : null}
        {google ? (
          google.ok ? (
            <Banner tone="ok">
              {google.message}{" "}
              {google.url ? (
                <a href={google.url} target="_blank" rel="noreferrer">
                  Open the Doc<span className="cap-sr-only"> (opens in a new tab)</span>
                </a>
              ) : null}
            </Banner>
          ) : (
            <Alert tone="crit">{google.message}</Alert>
          )
        ) : null}
        <div className="cap-cluster">
          {!onSite && maySave ? (
            <Button
              variant="primary"
              pending={busy}
              onClick={(event) => saveToSite(event.currentTarget)}
            >
              Save draft to the site
            </Button>
          ) : null}
          {onSite && maySave && saveLabel ? (
            <Button
              variant={data.status === "draft" ? "default" : "primary"}
              pending={busy}
              onClick={(event) => saveToSite(event.currentTarget)}
            >
              {/* Beside a scheduled update, plain "Update" could mean either; this one changes the live post now. */}
              {data.status === "published" && data.canPublish
                ? "Update the live post now"
                : saveLabel}
            </Button>
          ) : null}
          {onSite && data.canPublish && data.status === "scheduled" ? (
            <Button pending={busy} onClick={() => void send("unschedule")}>
              Revert to draft
            </Button>
          ) : null}
          {onSite && data.canPublish && data.status !== "published" ? (
            <Button onClick={(event) => ask("schedule", event.currentTarget)}>Schedule</Button>
          ) : null}
          {onSite && data.canPublish && data.status === "published" ? (
            <Button onClick={(event) => ask("schedule", event.currentTarget)}>
              {data.pendingUpdate ? "Replace the scheduled update" : "Schedule as an update"}
            </Button>
          ) : null}
          {unsaved && onSite ? (
            <Button
              variant="quiet"
              pending={busy}
              onClick={(event) => ask("discard", event.currentTarget)}
            >
              Discard unsaved changes
            </Button>
          ) : null}
        </div>
        {data.canSend && data.googleConnected ? (
          <div className="cap-cluster">
            <Button variant="quiet" pending={busy} onClick={() => void send("send-to-docs")}>
              Send to Google Docs
            </Button>
            {data.sentDoc ? (
              <Button
                variant="quiet"
                pending={busy}
                onClick={(event) => ask("import", event.currentTarget)}
              >
                Import from Docs
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
