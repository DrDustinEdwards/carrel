// The book file inspector's panels that are only their data: the Google Doc link and the checks (flags, the text checked now, AI drafts).

import { Button } from "capsomer/react/button";
import { Disclosure } from "capsomer/react/disclosure";
import { Field } from "capsomer/react/field";
import { ButtonLink } from "capsomer/react/link";
import { Panel } from "capsomer/react/panel";
import { RowList } from "capsomer/react/row-list";
import { Select } from "capsomer/react/select";
import { Status } from "capsomer/react/status";
import { Time } from "capsomer/react/time";
import { FlagRow } from "~/components/editor/flags-panel";

import type { Ask } from "~/components/writing/book-file-dialogs";
import type { ActionResult } from "~/lib/book-file/page-actions.server";
import type { BookFileData } from "~/lib/book-file/page.server";

export function GoogleDocPanel({
  data,
  chosen,
  setChosen,
  pending,
  ask,
  sendToDoc,
}: {
  data: BookFileData;
  chosen: string;
  setChosen: (id: string) => void;
  pending: boolean;
  ask: (opener: HTMLElement | null) => void;
  sendToDoc: () => void;
}) {
  if (!data.docs) return null;
  return (
    <Panel
      title="Google Doc"
      src={
        data.docLink ? (
          <>
            Last met <Time at={data.docLink.syncedAt} />
          </>
        ) : undefined
      }
    >
      <div className="cap-stack" data-gap="4">
        {data.docLink ? (
          <p className="app-note">
            Brought in from{" "}
            {data.docLink.url ? (
              <a href={data.docLink.url} target="_blank" rel="noopener noreferrer">
                {data.docLink.name}
              </a>
            ) : (
              data.docLink.name
            )}
            .
          </p>
        ) : null}
        <Field label="Doc" size="short">
          <Select
            name="doc"
            value={chosen}
            onChange={(event) => setChosen(event.currentTarget.value)}
            options={[
              { value: "", label: "Choose a Doc", disabled: true },
              ...data.docs.map((d) => ({
                value: d.id,
                label: d.name,
              })),
            ]}
          />
        </Field>
        <div className="cap-cluster">
          <Button
            pending={pending}
            disabledReason={chosen ? undefined : "Choose a Doc first."}
            onClick={(event) => ask(event.currentTarget)}
          >
            Bring in the Doc
          </Button>
          {data.docLink ? (
            <Button pending={pending} onClick={sendToDoc}>
              Send to the Doc
            </Button>
          ) : null}
        </div>
      </div>
    </Panel>
  );
}

export function FileChecksTab({
  data,
  openFlags,
  checked,
  busy,
  base,
  ask,
}: {
  data: BookFileData;
  openFlags: number;
  checked: Extract<ActionResult, { intent: "check" }>["findings"] | null;
  busy: boolean;
  base: string;
  ask: (ask: Ask, opener: HTMLElement | null) => void;
}) {
  return (
    <div className="cap-stack" data-gap="6">
      <Panel title="Flags" count={openFlags} id="flags">
        <div className="cap-stack" data-gap="4">
          {data.findings.length === 0 ? (
            <p>None.</p>
          ) : (
            <RowList label="Flags on this file" gap="xs">
              {data.findings.map((f) => (
                <FlagRow
                  key={f.id}
                  flag={f}
                  meta={f.line ? `line ${f.line}` : undefined}
                  onDismiss={
                    data.canPublish ? (button) => ask({ kind: "dismiss", id: f.id }, button) : null
                  }
                />
              ))}
            </RowList>
          )}
          {checked ? (
            <div role="status" className="cap-stack" data-gap="4">
              <h3 className="app-subhead">This text, checked now</h3>
              {checked.length === 0 ? (
                <p>Nothing flagged.</p>
              ) : (
                <RowList label="This text, checked now" gap="xs">
                  {checked.map((f, i) => (
                    <FlagRow
                      key={i}
                      flag={f}
                      status={<Status tone="warn">Found</Status>}
                      meta={f.line ? `line ${f.line}` : undefined}
                    />
                  ))}
                </RowList>
              )}
            </div>
          ) : null}
        </div>
      </Panel>
      {data.aiDrafts.length > 0 ? (
        <Panel title="AI drafts" count={data.aiDrafts.length}>
          <div className="cap-stack" data-gap="4">
            {data.aiDrafts.map((d) => (
              <Disclosure
                key={d.id}
                summary={
                  <>
                    {d.client}{" "}
                    <span className="cap-muted">
                      <Time at={d.createdAt} /> · {d.words} words
                    </span>
                  </>
                }
              >
                {d.note ? <p>{d.note}</p> : null}
                <p className="app-bible-body">{d.source}</p>
                <div className="cap-cluster">
                  <ButtonLink size="sm" to={`${base}/h/${data.path}?compare=ai&ai=${d.id}`}>
                    Compare with yours
                  </ButtonLink>
                  {data.canEdit ? (
                    <Button
                      size="sm"
                      pending={busy}
                      onClick={(event) => ask({ kind: "use-ai", id: d.id }, event.currentTarget)}
                    >
                      Use as the working copy
                    </Button>
                  ) : null}
                </div>
              </Disclosure>
            ))}
          </div>
        </Panel>
      ) : null}
    </div>
  );
}
