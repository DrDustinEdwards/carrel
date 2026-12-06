// The editor for one site item: the formatted editor (or Markdown) in a prose layout, in the item's
// live room, where everyone on the project works on one copy at once,
// with comments and suggestions; the site's own render in a sandboxed preview; and the writes the
// viewer's role allows, each sending the room's text through site-api's version check.

import { AiJobButtons, type AiJobAnswer } from "capsomer/react/ai-job-buttons";
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { useFetcher, useSearchParams } from "react-router";
import { useHydrated } from "capsomer/react/hooks";
import { Banner } from "capsomer/react/banner";
import { Button } from "capsomer/react/button";
import { useConfirmAction } from "capsomer/react/confirm-dialog";
import { OwnDraftBanner } from "~/components/draft-confirms";
import { useMessage } from "capsomer/react/message";
import { Panel } from "capsomer/react/panel";
import { type GateSite } from "capsomer/react/publish-gate";
import { Time } from "capsomer/react/time";
import { ItemStatus } from "~/components/item-status";
import { exact, parse } from "capsomer/behavior/time";

import { Inspector } from "capsomer/react/inspector";
import { commentsTab } from "~/components/editor/comments-tab";
import {
  EditorWorkspace,
  LayoutSwitch,
  PreviewPane,
  previewUrl,
  usePausedStamp,
  useSaveShortcut,
  useTypingRecede,
  useWorkspaceLayout,
} from "capsomer/react/editor-workspace";
import { ItemDetails } from "~/components/editor/item-details";
import { PostFields } from "~/components/editor/post-fields";
import { useRoomEditing } from "~/components/editor/room-editing";
import { HistoryPanel } from "~/components/history/history-panel";
import { WritingSurface } from "~/components/editor/writing-surface";
import { routerRenderLink } from "capsomer/react/link";
import { SiteBinder } from "~/components/writing/binder";
import { errorMessage } from "@dustinedwards/site-runtime/log";
import { joinSource, splitSource } from "@drdustinedwards/site-helpers/frontmatter";
import { kindNoun, kindWord } from "~/lib/kind-words";
import { siteState } from "~/lib/save-state";
import { transitionsFor } from "capsomer/publish-transition";
import { PageHead } from "capsomer/react/page-head";
import { siteFigureMarkup } from "~/lib/site-markdown";

import { DraftPanel } from "~/components/editor/draft-panel";
import { ChecksTab, SearchTab } from "~/components/editor/inspector-tabs";
import { EditorDialogs, type Ask } from "~/components/editor/editor-dialogs";
import { useEditorChecks } from "~/components/editor/use-checks";
import { loadEditor } from "~/lib/editor/page.server";
import { runEditorAction, type ActionResult } from "~/lib/editor/page-actions.server";

import type { Route } from "./+types/editor";
import "capsomer/editor-workspace.css";
import "capsomer/ai-job-buttons.css";
import "capsomer/inspector.css";

export function loader(args: Route.LoaderArgs): ReturnType<typeof loadEditor> {
  return loadEditor(args);
}

export function action(args: Route.ActionArgs): Promise<ActionResult> {
  return runEditorAction(args);
}

const MergePanel = lazy(() => import("~/components/editor/merge-panel"));

export function meta({ loaderData: data }: Route.MetaArgs) {
  return [{ title: data ? `${data.title || data.itemId} · Carrel` : "Carrel" }];
}

export default function EditorRoute({ loaderData }: Route.ComponentProps) {
  // A new item gets a fresh editor, not the last item's cursor and history.
  return <Editor key={`${loaderData.project.slug}/${loaderData.itemId}`} data={loaderData} />;
}

function Editor({ data }: { data: Route.ComponentProps["loaderData"] }) {
  // `?tab=checks` opens the inspector on that tab (a link from Home's flags lands on the checks).
  const [params] = useSearchParams();
  // A time in a string prop is in UTC until hydrated, as Capsomer's Time draws one.
  const hydrated = useHydrated();
  const exactTime = (iso: string) => exact(parse(iso), hydrated ? undefined : "UTC");
  const [layout, chooseLayout] = useWorkspaceLayout("carrel:editor-layout");
  const asking = useConfirmAction<Ask>();
  const writer = useFetcher<ActionResult>();
  const aiJob = useFetcher<AiJobAnswer>();
  const { say } = useMessage();
  useTypingRecede();

  const editing = useRoomEditing(data);
  const { room, source, setSource } = editing;
  // The room's text when this person opened Publish; the publish is refused if it changed while the dialog was open.
  const shownAtPublish = useRef("");

  // Reading only: no room (the site did not answer), or a role that suggests, whose changes the room marks.
  const readOnly = !data.room;
  const live = data.status === "published" || data.status === "scheduled";
  const onSite = data.version !== null;
  // Changes to a live post change the public site, which is the Owner's to do, or the Author's on their own post.
  const maySave = data.canEdit && (!live || data.canPublish);

  const outcome = writer.data?.intent === "write" ? writer.data.outcome : null;

  // The preview reads the room's copy, which the room keeps a second behind the typing.
  const previewAt = usePausedStamp(source, 2000, data.baseVersion ?? "");

  const waiting = useRef<((result: ActionResult) => void) | null>(null);
  const [held, setHeld] = useState<unknown>(null);
  // Before a write the room is asked to confirm it has every change made here, so the save holds them.
  const send = async (intent: string, extra: Record<string, string> = {}) => {
    await room.flush();
    return new Promise<ActionResult>((resolve) => {
      waiting.current = resolve;
      void writer.submit({ intent, ...extra }, { method: "post" });
    });
  };
  useEffect(() => {
    if (writer.state === "idle" && writer.data && waiting.current) {
      const done = waiting.current;
      waiting.current = null;
      done(writer.data);
    }
  }, [writer.state, writer.data]);

  // The publish controls' two verbs. A rejection carries the site's own words, which the gate says.
  const writeThrough = async (intent: string, extra: Record<string, string> = {}) => {
    setHeld(true);
    const result = await send(intent, extra);
    setHeld(result.intent === "write" ? result.outcome : null);
    if (result.intent !== "write") throw new Error("The site did not answer.");
    if (!result.outcome.ok) throw new Error(result.outcome.message);
  };

  const unpublish = async () => {
    try {
      await writeThrough("unpublish");
    } catch (error) {
      return say(`Could not unpublish: ${errorMessage(error)}`);
    }
    say(`Unpublished from ${data.project.site}.`, {
      undo: () => writeThrough("publish", { confirm: "first-publish" }),
      undone: `Published to ${data.project.site} again.`,
    });
  };

  const said = useRef<unknown>(null);
  const gated = held === true || (outcome !== null && held === outcome);
  useEffect(() => {
    if (writer.state !== "idle" || !outcome || said.current === outcome || gated) return;
    said.current = outcome;
    if (outcome.ok)
      say(
        outcome.action === "save"
          ? "Saved to the site."
          : outcome.action === "schedule"
            ? outcome.status === "published"
              ? "Update scheduled. The live post stays as it is until then."
              : "Scheduled."
            : outcome.action === "unschedule"
              ? outcome.status === "published"
                ? "Scheduled update canceled. The live post is unchanged."
                : "Unscheduled. It is a draft again."
              : outcome.action === "publish"
                ? "Published."
                : "Returned to draft.",
      );
  }, [outcome, writer.state, say, gated]);

  // Cmd+S saves in place: a draft stays a draft, a live post is updated.
  useSaveShortcut(() => {
    if (maySave && writer.state === "idle") saveToSite(null);
  });

  const busy = writer.state !== "idle";
  const transitions = data.status
    ? transitionsFor(data.status === "draft" ? "draft" : "published", data.everPublished)
    : [];
  const saveTransition = transitions.find((t) => t.id === "save-draft" || t.id === "save");
  const saveState =
    room.status === "offline"
      ? "Offline: changes wait here"
      : room.unsaved
        ? onSite
          ? "Changes kept in Carrel, not yet on the site"
          : "Kept in Carrel, not yet on the site"
        : onSite
          ? siteState(data.status, data.everPublished)
          : "";
  // Absolute, not relative: from /p/x/e/item a bare "preview" would resolve to /p/x/e/preview.
  const previewBase = `/p/${encodeURIComponent(data.project.slug)}/e/${encodeURIComponent(data.itemId)}/preview`;
  const previewSrc = previewUrl(previewBase, previewAt);
  const failure = outcome && !outcome.ok && !gated ? outcome : null;
  const google = writer.data?.intent === "google" && !busy ? writer.data : null;

  const gateSite: GateSite = {
    id: data.project.siteId,
    name: data.project.site,
    first: !data.everPublished,
    published:
      data.status === "published" && data.liveUrl
        ? { at: data.publishedAt ?? "", url: data.liveUrl }
        : null,
    hold:
      data.status === "scheduled" && data.publishAt
        ? {
            reason: "scheduled",
            untilLabel: exactTime(data.publishAt),
            text: `Scheduled for ${exactTime(data.publishAt)}`,
          }
        : null,
  };
  const { seo, gateChecks } = useEditorChecks(data, source);

  const historyPath = `/p/${encodeURIComponent(data.project.slug)}/e/${encodeURIComponent(data.itemId)}/history`;
  const ask = (
    kind:
      | "discard"
      | "drop-draft"
      | "put-draft"
      | "import"
      | "schedule"
      | "dismiss"
      | "save-live"
      | "unschedule"
      | "publish",
    opener: HTMLElement | null,
    flag?: number,
  ) => asking.ask({ kind, flag }, opener);
  // A save to a live post with an update waiting changes the live post now, and the update's own text
  // still replaces it when it runs (site-api v0.10.0), so the person is told first.
  function saveToSite(opener: HTMLElement | null) {
    if (data.pendingUpdate && data.status === "published") ask("save-live", opener);
    else void send("save");
  }

  return (
    <div className="cap-admin-page app-editor" data-layout={layout}>
      <PageHead
        renderLink={routerRenderLink}
        crumbs={[
          { label: data.project.name, href: `/p/${data.project.slug}` },
          { label: kindWord(data.kind) },
        ]}
        title={data.title || data.itemId}
        actions={<LayoutSwitch value={layout} onChange={chooseLayout} />}
      />
      <div className="cap-cluster" data-gap="3">
        <ItemStatus status={data.status} />
        {data.path ? <span className="cap-mono">{data.path}</span> : null}
      </div>

      <div className="app-notices" data-cap-recede="">
        {data.siteError ? <Banner tone="warn">{data.siteError}</Banner> : null}
        {data.behind ? (
          <Banner tone="warn" title="The site's copy changed">
            {data.merge && data.canEdit
              ? "It changed after this text was started, so a save is refused until the two are merged below. Nothing here is lost."
              : "It changed after this text was started, so a save is refused until someone who may edit merges the two."}
          </Banner>
        ) : null}
        {data.merge && data.canEdit && !readOnly ? (
          <Suspense fallback={null}>
            <MergePanel
              key={`${data.merge.from}:${data.merge.siteVersion}`}
              plan={data.merge.plan}
              pending={busy}
              onApply={(picks) =>
                void send("merge", {
                  picks: JSON.stringify(picks),
                  from: data.merge!.from,
                  fromVersion: data.merge!.fromVersion,
                  siteVersion: data.merge!.siteVersion,
                }).then((result) => {
                  if (result.intent === "merge") say(result.message);
                })
              }
            />
          </Suspense>
        ) : null}
        {data.ownDraft && data.canEdit ? (
          <OwnDraftBanner updatedAt={data.ownDraft.updatedAt} busy={busy} ask={asking.ask} />
        ) : null}
        {data.aiPublished && data.status === "published" ? (
          <Banner tone="info">
            {data.aiPublished.line} <Time at={data.aiPublished.at} format="exact" />
          </Banner>
        ) : null}
        {data.canEdit && live && !data.canPublish ? (
          <Banner tone="info">
            Changes stay in Carrel until the Owner or an Author sends them to the site.
          </Banner>
        ) : null}
        {data.scheduleError ? (
          <Banner tone="warn" title="The schedule was not sent at its time">
            {data.scheduleError} Schedule it again once that is fixed, or cancel it.
          </Banner>
        ) : null}
        {data.pendingUpdate && data.status === "published" ? (
          <Banner
            tone="info"
            title={
              <>
                An update is scheduled for <Time at={data.pendingUpdate.publishAt} format="exact" />
              </>
            }
            actions={
              data.canPublish ? (
                <>
                  {data.pendingUpdate.source ? (
                    <Button size="sm" onClick={() => setSource(data.pendingUpdate!.source)}>
                      Edit the update
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="danger"
                    pending={busy}
                    onClick={(event) => ask("unschedule", event.currentTarget)}
                  >
                    Cancel the update
                  </Button>
                </>
              ) : undefined
            }
          >
            The live {kindNoun(data.kind)} stays as it is until then.
          </Banner>
        ) : null}
      </div>

      <div className="app-editor-grid">
        <div className="app-editor-main">
          <EditorWorkspace
            layout={layout}
            write={
              <>
                {data.room ? editing.bar : null}
                <WritingSurface
                  label={kindWord(data.kind)}
                  value={splitSource(source).body}
                  onChange={(body) => setSource(joinSource({ ...splitSource(source), body }))}
                  readOnly={readOnly}
                  room={
                    data.room
                      ? { rich: editing.rich, markdownLocked: editing.markdownLocked }
                      : undefined
                  }
                  onEditor={editing.setEditor}
                  linkTargets={data.linkTargets.map((t) => ({
                    href: t.href,
                    title: t.title,
                    hint: t.href,
                    note: t.state !== "published" ? `not live yet (${t.state})` : undefined,
                  }))}
                  media={
                    data.media
                      ? {
                          ...data.media,
                          figure: (url: string, alt: string, caption?: string) =>
                            siteFigureMarkup(data.project.siteId, url, alt, caption),
                        }
                      : null
                  }
                  chart={{
                    action: previewBase,
                    source: (block) => joinSource({ ...splitSource(source), body: block }),
                  }}
                />
              </>
            }
            preview={
              <PreviewPane
                title={`Preview of ${data.title || data.itemId} as ${data.project.site} renders it`}
                src={previewSrc}
              />
            }
          />
        </div>

        <Inspector
          className="app-editor-side"
          initialTab={params.get("tab")}
          label={`About this ${kindNoun(data.kind)}`}
          head={
            <>
              <DraftPanel
                data={data}
                saveState={saveState}
                failure={failure}
                google={google}
                onSite={onSite}
                maySave={maySave}
                busy={busy}
                saveLabel={saveTransition?.label ?? null}
                unsaved={room.unsaved}
                saveToSite={saveToSite}
                send={send}
                ask={ask}
              />
            </>
          }
          tabs={[
            {
              value: "details",
              label: "Details",
              content: (
                <div className="cap-stack" data-gap="6">
                  {/* The front matter is not something a suggestion can mark, so only someone who may edit changes it. */}
                  <ItemDetails
                    source={source}
                    onChange={setSource}
                    readOnly={readOnly || !data.canEdit}
                    sections={data.sections}
                    kind={data.kind}
                    searchFields={seo ? data.searchFields : []}
                  />
                  {data.postFields.length > 0 && (!data.kind || data.kind === "post") ? (
                    <PostFields
                      source={source}
                      onChange={setSource}
                      readOnly={readOnly || !data.canEdit}
                      listed={data.postFields}
                      origin={data.origin}
                      media={data.media}
                    />
                  ) : null}
                  {data.canEdit ? (
                    <AiJobButtons
                      action={`/p/${data.project.slug}/e/${data.itemId}/ai-write`}
                      Form={aiJob.Form}
                      answer={aiJob.data}
                      pending={aiJob.state !== "idle"}
                      buttons={[
                        { job: "continue", label: "Continue my draft" },
                        { job: "edit", label: "Suggest edits" },
                        ...(seo ? [{ job: "seo", label: "Write the search description" }] : []),
                      ]}
                    />
                  ) : null}
                </div>
              ),
            },
            {
              value: "checks",
              label: "Checks",
              count: gateChecks.filter((c) => !c.ok).length,
              content: (
                <ChecksTab
                  data={data}
                  gateChecks={gateChecks}
                  gateSite={gateSite}
                  onSite={onSite}
                  busy={busy}
                  hydrated={hydrated}
                  onPublish={() => {
                    shownAtPublish.current = source;
                    ask("publish", null);
                  }}
                  onUnpublish={() => void unpublish()}
                  onDismiss={(button, flag) => ask("dismiss", button, flag)}
                />
              ),
            },
            commentsTab(data.room ? editing.panels : null),
            {
              value: "search",
              label: "Search",
              content: seo ? (
                <SearchTab
                  data={data}
                  seo={seo}
                  source={source}
                  setSource={setSource}
                  readOnly={readOnly || !data.canEdit}
                />
              ) : null,
            },
            {
              value: "history",
              label: "History",
              content: (
                <div className="cap-stack" data-gap="6">
                  {data.revisions || data.historyError ? (
                    <HistoryPanel
                      revisions={data.revisions}
                      revisionCount={data.revisionCount}
                      historyError={data.historyError}
                      historyPath={historyPath}
                      againstSite={room.unsaved && onSite}
                      aiDrafts={data.aiDrafts}
                    />
                  ) : null}
                  <Panel title="Binder">
                    <SiteBinder nodes={data.binder} current={data.itemId} />
                  </Panel>
                </div>
              ),
            },
          ]}
        />
      </div>

      <EditorDialogs
        data={data}
        asking={asking}
        writer={writer}
        send={send}
        writeThrough={writeThrough}
        shownAtPublish={shownAtPublish}
      />
    </div>
  );
}
