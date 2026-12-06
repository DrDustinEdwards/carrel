// The editor for one file in a book: a scene, a bible entry, an outline or the title page. The same
// editor as posts, in the file's live room, where everyone on the book works on one copy at once with
// comments and suggestions, and Save, which commits the room's text to Git with the version it started
// from. Beside a scene: its flags and the bible entries it names.

import { useEffect, useRef, useState } from "react";
import { useFetcher, useSearchParams, type ShouldRevalidateFunctionArgs } from "react-router";
import { Link, ButtonLink, routerRenderLink } from "capsomer/react/link";
import { Alert, Banner } from "capsomer/react/banner";
import { Button } from "capsomer/react/button";
import { useConfirmAction } from "capsomer/react/confirm-dialog";
import { OwnDraftBanner } from "~/components/draft-confirms";
import { Disclosure } from "capsomer/react/disclosure";
import { useMessage } from "capsomer/react/message";
import { Panel } from "capsomer/react/panel";
import { Pill } from "capsomer/react/status";
import { PageHead } from "capsomer/react/page-head";

import { AiJobButtons, type AiJobAnswer } from "capsomer/react/ai-job-buttons";
import { useRoomEditing } from "~/components/editor/room-editing";
import { WritingSurface } from "~/components/editor/writing-surface";
import { FrontmatterFields } from "capsomer/react/frontmatter-fields";
import { Inspector } from "capsomer/react/inspector";
import { commentsTab } from "~/components/editor/comments-tab";
import { joinSource, splitSource } from "@drdustinedwards/site-helpers/frontmatter";
import { useSaveShortcut, useTypingRecede } from "capsomer/react/editor-workspace";
import { Binder } from "~/components/writing/binder";

import { countProseWords, titleFromSegment } from "~/lib/novels/layout";

import { BookFileDialogs, type Ask } from "~/components/writing/book-file-dialogs";
import { FileChecksTab, GoogleDocPanel } from "~/components/writing/book-file-panels";
import { loadBookFile } from "~/lib/book-file/page.server";
import { runBookFileAction, type ActionResult } from "~/lib/book-file/page-actions.server";

import type { Route } from "./+types/book.file";
import { plural } from "@drdustinedwards/site-helpers/text";

import "capsomer/editor-workspace.css";
import "capsomer/ai-job-buttons.css";
import "capsomer/inspector.css";
export function loader(args: Route.LoaderArgs): ReturnType<typeof loadBookFile> {
  return loadBookFile(args);
}

export function action(args: Route.ActionArgs): Promise<ActionResult> {
  return runBookFileAction(args);
}

export function meta({ loaderData: data }: Route.MetaArgs) {
  return [
    {
      title: data ? `${data.label} · ${data.project.name} · Carrel` : "Carrel",
    },
  ];
}

export function shouldRevalidate({
  formData,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  const intent = formData?.get("intent");
  if (intent === "check") return false;
  return defaultShouldRevalidate;
}

export default function BookFileRoute({ loaderData }: Route.ComponentProps) {
  return <BookFile key={`${loaderData.project.slug}/${loaderData.path}`} data={loaderData} />;
}

function BookFile({ data }: { data: Route.ComponentProps["loaderData"] }) {
  // `?tab=checks` opens the inspector on that tab (a link from Home's flags lands on the checks).
  const [params] = useSearchParams();
  const asking = useConfirmAction<Ask>();
  const writer = useFetcher<ActionResult>();
  const checker = useFetcher<ActionResult>();
  const aiJob = useFetcher<AiJobAnswer>();
  const { say } = useMessage();
  useTypingRecede();
  const base = `/b/${data.project.slug}`;

  const editing = useRoomEditing(data);
  const { room, source, setSource } = editing;
  const readOnly = !data.room;

  // Words this person pasted or dropped into the text and not yet reported: they reach the file but
  // were not typed, so the day's count leaves them out (ruling 6). A save carries the count, and the
  // part it carried comes off once the server has it.
  const untyped = useRef(0);
  const untypedSent = useRef(0);
  const countUntyped = (text: string | undefined) => {
    if (data.canEdit && text) untyped.current += countProseWords(text);
  };

  const outcome = writer.data?.intent === "save" ? writer.data.outcome : null;
  useEffect(() => {
    if (outcome?.ok && writer.state === "idle")
      untyped.current = Math.max(0, untyped.current - untypedSent.current);
    if (writer.state === "idle") untypedSent.current = 0;
  }, [outcome, writer.state]);
  // A discard or an AI draft taken replaces the text, and what was pasted into it goes with it.
  useEffect(() => {
    if (
      writer.state === "idle" &&
      (writer.data?.intent === "discard" || writer.data?.intent === "use-ai-draft")
    )
      untyped.current = 0;
  }, [writer.state, writer.data]);

  const said = useRef<unknown>(null);
  useEffect(() => {
    if (!outcome?.ok || writer.state !== "idle" || said.current === outcome) return;
    said.current = outcome;
    say(
      `Saved to Git (${outcome.commit.slice(0, 7)}). ${outcome.findings.length === 0 ? "Nothing flagged." : `${plural(outcome.findings.length, "flag")}; see the list.`}`,
    );
  }, [outcome, writer.state, say]);

  const docs = useFetcher<ActionResult>();
  const [chosen, setChosen] = useState(data.docLink?.id ?? "");
  const docSaid = useRef<unknown>(null);
  useEffect(() => {
    const r = docs.data;
    if (docs.state !== "idle" || !r || docSaid.current === r) return;
    docSaid.current = r;
    // The Doc's text replaced the room's, and what was pasted into it went with it.
    if (r.intent === "bring-in-doc" && r.brought) untyped.current = 0;
    if (r.intent === "bring-in-doc")
      say(
        r.refused ??
          (r.brought
            ? `Brought in ${r.brought.title}: ${plural(r.brought.suggestions, "suggestion")} and ${plural(r.brought.threads, "comment thread")} from Google${r.brought.dropped ? `; ${plural(r.brought.dropped, "image or other piece")} the editor has no place for stayed in the Doc` : ""}. Nothing is in Git until you save.`
            : ""),
      );
    if (r.intent === "send-to-doc" && (r.refused || r.sent)) {
      const s = r.sent;
      say(
        r.refused ??
          [
            `Sent to the Doc: ${plural(s!.suggested, "edit")} suggested, ${plural(s!.commented, "comment")} added`,
            s!.accepted || s!.rejected
              ? `, ${s!.accepted} of Google's suggestions accepted and ${s!.rejected} rejected as you did here`
              : "",
            s!.undecided
              ? `; ${plural(s!.undecided, "suggestion")} left open, as the text did not say which way`
              : "",
            s!.skipped.length
              ? `; ${plural(s!.skipped.length, "change")} Google could not place`
              : "",
            ".",
          ].join(""),
      );
    }
  }, [docs.state, docs.data, say]);

  // Before a save the room is asked to confirm it has every change made here, so the save holds them.
  const send = async (intent: string, extra: Record<string, string> = {}) => {
    await room.flush();
    if (intent === "save") untypedSent.current = untyped.current;
    return writer.submit(
      {
        intent,
        untyped: String(intent === "save" ? untyped.current : 0),
        ...extra,
      },
      { method: "post" },
    );
  };

  useSaveShortcut(() => {
    if (data.canEdit && data.connected && writer.state === "idle") void send("save");
  });

  const busy = writer.state !== "idle";
  const checked = checker.data?.intent === "check" ? checker.data.findings : null;
  const saveState =
    room.status === "offline"
      ? "Offline: changes wait here"
      : room.unsaved
        ? "Changes kept in Carrel, not yet in Git"
        : data.version
          ? "Matches Git"
          : "";
  const openFlags = data.findings.filter((f) => f.status === "open").length;

  const crumbs: { label: string; href?: string }[] = [{ label: data.project.name, href: base }];
  if (data.kind === "scene")
    crumbs.push({
      label: titleFromSegment(data.path.split("/")[1]!),
      href: `${base}/c/${data.path.split("/")[1]}`,
    });
  crumbs.push({ label: data.label });

  return (
    <div className="cap-admin-page app-editor">
      <PageHead
        renderLink={routerRenderLink}
        crumbs={crumbs}
        title={data.label}
        actions={
          data.version ? <ButtonLink to={`${base}/h/${data.path}`}>History</ButtonLink> : undefined
        }
      />
      <div className="cap-cluster" data-gap="3">
        <span className="cap-mono">
          {data.project.book}/{data.path}
        </span>
        {data.version ? null : <Pill variant="outline">Not in Git yet</Pill>}
      </div>

      <div className="app-notices" data-cap-recede="">
        {data.connectionDetail ? <Banner tone="warn">{data.connectionDetail}</Banner> : null}
        {data.behind ? (
          <Banner tone="warn" title="Git moved on">
            This file changed in Git after this copy was started, so saving it will be refused.
            Discard the unsaved changes to load Git's version, then make them again.
          </Banner>
        ) : null}
        {data.ownDraft && data.canEdit ? (
          <OwnDraftBanner updatedAt={data.ownDraft.updatedAt} busy={busy} ask={asking.ask} />
        ) : null}
        {data.problems.length > 0 ? (
          <Banner tone="warn" title="The header has lines Carrel does not read">
            {data.problems.map((p) => `line ${p.line}`).join(", ")}. Use key: value, key: [a, b], or
            one - item per line.
          </Banner>
        ) : null}
      </div>

      <div className="app-editor-grid">
        <div className="app-editor-main">
          <section
            aria-label="Write"
            onPasteCapture={(event) => countUntyped(event.clipboardData?.getData("text/plain"))}
            onDropCapture={(event) => countUntyped(event.dataTransfer?.getData("text/plain"))}
          >
            {data.room ? editing.bar : null}
            <WritingSurface
              label={data.kind === "scene" ? "Scene" : "File"}
              value={splitSource(source).body}
              onChange={(body) => setSource(joinSource({ ...splitSource(source), body }))}
              readOnly={readOnly}
              linkTargets={[]}
              dialect="plain"
              room={
                data.room
                  ? {
                      rich: editing.rich,
                      markdownLocked: editing.markdownLocked,
                    }
                  : undefined
              }
              onEditor={editing.setEditor}
            />
          </section>
        </div>

        <Inspector
          className="app-editor-side"
          initialTab={params.get("tab")}
          label={data.kind === "scene" ? "About this scene" : "About this file"}
          head={
            <>
              {data.canEdit ? (
                <Panel>
                  <div className="cap-stack" data-gap="4">
                    <p role="status" className="app-savestate">
                      {saveState}
                    </p>
                    {outcome && !outcome.ok ? <Alert tone="crit">{outcome.message}</Alert> : null}
                    {data.version ? (
                      <AiJobButtons
                        action={`${base}/ai-write`}
                        Form={aiJob.Form}
                        answer={aiJob.data}
                        pending={aiJob.state !== "idle"}
                        fields={{ path: data.path }}
                        buttons={[
                          { job: "continue", label: "Continue this file" },
                          { job: "edit", label: "Suggest edits" },
                        ]}
                      />
                    ) : null}
                    <div className="cap-cluster">
                      <Button
                        variant="primary"
                        pending={busy}
                        disabledReason={
                          !data.connected
                            ? "Git is not connected, so saving waits. The text is kept here in Carrel."
                            : undefined
                        }
                        onClick={() => void send("save")}
                      >
                        Save to Git
                      </Button>
                      <Button
                        pending={checker.state !== "idle"}
                        onClick={() =>
                          void checker.submit({ intent: "check", source }, { method: "post" })
                        }
                      >
                        Check this text
                      </Button>
                      {room.unsaved && data.version ? (
                        <Button
                          variant="quiet"
                          pending={busy}
                          onClick={(event) => asking.ask({ kind: "discard" }, event.currentTarget)}
                        >
                          Discard unsaved changes
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </Panel>
              ) : null}
              <GoogleDocPanel
                data={data}
                chosen={chosen}
                setChosen={setChosen}
                pending={docs.state !== "idle"}
                ask={(opener) => asking.ask({ kind: "bring-doc" }, opener)}
                sendToDoc={() =>
                  void room
                    .flush()
                    .then(() => docs.submit({ intent: "send-to-doc" }, { method: "post" }))
                }
              />
            </>
          }
          tabs={[
            {
              value: "details",
              label: "Details",
              content: (
                <FrontmatterFields
                  source={source}
                  onChange={setSource}
                  readOnly={readOnly || !data.canEdit}
                  legend="Header"
                  empty={<p className="app-note">No header.</p>}
                />
              ),
            },
            {
              value: "checks",
              label: "Checks",
              count: openFlags,
              content: (
                <FileChecksTab
                  data={data}
                  openFlags={openFlags}
                  checked={checked}
                  busy={busy}
                  base={base}
                  ask={(ask, opener) => asking.ask(ask, opener)}
                />
              ),
            },
            commentsTab(data.room ? editing.panels : null),
            {
              value: "bible",
              label: "Bible",
              content:
                data.kind !== "scene" ? null : (
                  <Panel title="From the bible" count={data.bible.length}>
                    {data.bible.length === 0 ? (
                      <p className="cap-muted">No entries.</p>
                    ) : (
                      <div className="cap-stack" data-gap="4">
                        {data.bible.map((b) => (
                          <Disclosure
                            key={b.path}
                            summary={
                              <>
                                {b.name} <span className="cap-muted">{b.kind}</span>
                              </>
                            }
                          >
                            <p className="app-bible-body">{b.body || "(no notes)"}</p>
                            <Link to={`${base}/f/${b.path}`}>Open</Link>
                          </Disclosure>
                        ))}
                      </div>
                    )}
                  </Panel>
                ),
            },
            {
              value: "binder",
              label: "Binder",
              content: (
                <Panel>
                  <Binder
                    nodes={data.binder}
                    book={data.project.slug}
                    current={data.path}
                    canEdit={data.canEdit && data.connected}
                  />
                </Panel>
              ),
            },
          ]}
        />
      </div>

      <BookFileDialogs
        data={data}
        asking={asking}
        writer={writer}
        docs={docs}
        send={send}
        chosen={chosen}
      />
    </div>
  );
}
