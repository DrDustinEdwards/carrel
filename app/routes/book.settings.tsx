// A book's Settings tab: the scene status list the outliner and the corkboard use, sharing the book
// with a coauthor, the authorship record, and where the book lives in Git.

import { Form, redirect, useFetcher, useNavigation } from "react-router";
import { Link } from "capsomer/react/link";
import { Alert, Banner } from "capsomer/react/banner";
import { Button } from "capsomer/react/button";
import { Disclosure } from "capsomer/react/disclosure";
import { Field } from "capsomer/react/field";
import { ConfirmDialog, useConfirmAction } from "capsomer/react/confirm-dialog";
import { Panel } from "capsomer/react/panel";

import { BookHead } from "~/components/book-head";
import { SharePanel } from "~/components/share-panel";
import { LabelColorList } from "capsomer/react/label-color-list";
import { LabelColorEditor } from "capsomer/react/label-color-editor";

import { deleteBook } from "~/lib/book-project.server";
import { bookHead, bookRepo, requireBookProject } from "~/lib/books.server";
import { getEnv, getViewer } from "~/lib/context";
import { foxingRelease, setFoxingRelease } from "~/lib/foxing-release.server";
import { shareFromForm } from "~/lib/people-admin.server";
import { can } from "~/lib/roles";
import { saveStatusList, statusList } from "~/lib/writing.server";
import { rowsFromForm } from "capsomer/behavior/label-color-list";
import { readForm } from "~/lib/form.server";
import { confirmationRequired, confirmationSatisfied } from "@dustinedwards/site-runtime/confirm";

import type { Route } from "./+types/book.settings";

export function meta({ loaderData: data }: Route.MetaArgs) {
  return [{ title: data ? `Settings · ${data.head.name} · Carrel` : "Carrel" }];
}

export async function loader({ params, context }: Route.LoaderArgs) {
  const env = getEnv(context);
  const project = await requireBookProject(env.DB, getViewer(context), params.project, "read");
  const [status, head] = await Promise.all([statusList(env.DB, project), bookHead(env, project)]);
  return {
    head,
    canEdit: can(project.role, "edit"),
    canShare: can(project.role, "manage"),
    canDelete: getViewer(context).isOwner,
    foxing: can(project.role, "send_external")
      ? { release: await foxingRelease(env.DB, project) }
      : null,
    connectionDetail: bookRepo(env).detail,
    labels: status.labels,
  };
}

export async function action({ params, request, context }: Route.ActionArgs) {
  const env = getEnv(context);
  const viewer = getViewer(context);
  const form = await readForm(request);
  const intent = String(form.get("intent") ?? "");
  if (intent === "share") {
    const project = await requireBookProject(env.DB, viewer, params.project, "read");
    return { share: await shareFromForm(env, viewer, project.id, form) };
  }
  if (intent === "delete") {
    if (!confirmationSatisfied(form)) throw confirmationRequired();
    const project = await requireBookProject(env.DB, viewer, params.project, "manage");
    const { repo, detail } = bookRepo(env);
    if (!repo) return { deleted: false, error: detail };
    const done = await deleteBook(env.DB, repo, viewer, project);
    return done.ok ? redirect("/books") : { deleted: false, error: done.error };
  }
  if (intent === "foxing") {
    const project = await requireBookProject(env.DB, viewer, params.project, "read");
    const linked = await setFoxingRelease(env.DB, project, String(form.get("release") ?? ""));
    return { foxing: true, error: linked.ok ? null : linked.error };
  }
  if (intent !== "labels") throw new Response("Bad request", { status: 400 });
  const project = await requireBookProject(env.DB, viewer, params.project, "edit");
  const saved = await saveStatusList(
    env.DB,
    project,
    rowsFromForm(form.getAll("label"), form.getAll("color")),
  );
  return saved.ok ? { saved: true, error: null } : { saved: false, error: saved.error };
}

export default function BookSettings({ loaderData, actionData }: Route.ComponentProps) {
  const { head, canEdit, canShare, canDelete, foxing, connectionDetail, labels } = loaderData;
  const linked = actionData && "foxing" in actionData ? actionData : null;
  const remover = useFetcher<typeof action>();
  const removing = useConfirmAction<true>();
  const navigation = useNavigation();
  const saving = navigation.state !== "idle" && navigation.formData?.get("intent") === "labels";
  const base = `/b/${head.slug}`;
  const result = actionData && "saved" in actionData ? actionData : null;
  const deleteError = remover.data && "deleted" in remover.data ? remover.data.error : null;

  return (
    <div className="cap-admin-page">
      <BookHead book={head} section="settings" />

      <div className="cap-panes">
        <Panel title="Scene statuses" count={labels.length}>
          <div className="cap-stack" data-gap="4">
            <LabelColorList labels={labels} label="Statuses" />
            <p className="cap-muted app-note">A scene takes one with status: in its header.</p>
            {result?.error ? (
              <Alert tone="crit">{result.error}</Alert>
            ) : result?.saved ? (
              <Banner tone="ok">The status list is saved.</Banner>
            ) : null}
            {canEdit ? (
              <Disclosure summary="Edit the list" defaultOpen={Boolean(result?.error)}>
                <Form method="post" className="cap-stack" data-gap="4">
                  <input type="hidden" name="intent" value="labels" />
                  <p className="cap-muted app-note">
                    Clear a label to remove it; renaming one does not change the scenes that carry
                    the old word.
                  </p>
                  <LabelColorEditor labels={labels} />
                  <div className="cap-cluster" data-gap="3">
                    <Button type="submit" pending={saving}>
                      Save the list
                    </Button>
                  </div>
                </Form>
              </Disclosure>
            ) : null}
          </div>
        </Panel>

        <Panel title="The book">
          <dl className="cap-summary-list">
            <div>
              <dt>Folder</dt>
              <dd>
                <span className="cap-mono">{head.book}/</span>
              </dd>
            </div>
            <div>
              <dt>Git</dt>
              <dd>{head.connected ? "Connected" : connectionDetail}</dd>
            </div>
            <div>
              <dt>Title page</dt>
              <dd>
                <Link to={`${base}/f/book.md`}>book.md</Link>
              </dd>
            </div>
            <div>
              <dt>Authorship record</dt>
              <dd>
                <Link to={`${base}/authorship`} reloadDocument>
                  Download the record
                </Link>
              </dd>
            </div>
            <div>
              <dt>People</dt>
              <dd>
                <Link to="/people">All people</Link>
              </dd>
            </div>
          </dl>
        </Panel>
      </div>

      {foxing ? (
        <Panel title="Foxing">
          <Form method="post" className="cap-stack" data-gap="4">
            <input type="hidden" name="intent" value="foxing" />
            {linked?.error ? (
              <Alert tone="crit">{linked.error}</Alert>
            ) : linked ? (
              <Banner tone="ok">Saved.</Banner>
            ) : null}
            <Field
              label="The book's page on Foxing"
              help="Start the book on Foxing, then paste its address here. Each chapter is sent from its own page."
            >
              <input
                className="cap-input"
                name="release"
                defaultValue={foxing.release ?? ""}
                autoComplete="off"
              />
            </Field>
            <div className="cap-cluster" data-gap="3">
              <Button type="submit">Save</Button>
            </div>
          </Form>
        </Panel>
      ) : null}

      {canShare ? <SharePanel site={false} /> : null}

      {canDelete ? (
        <Panel title="Delete book">
          <div className="cap-stack" data-gap="4">
            {deleteError ? <Alert tone="crit">{deleteError}</Alert> : null}
            <div className="cap-cluster" data-gap="3">
              <Button variant="danger" onClick={(event) => removing.ask(true, event.currentTarget)}>
                Delete book
              </Button>
            </div>
          </div>
          <ConfirmDialog
            {...removing.props}
            open={removing.subject !== null}
            title={`Delete ${head.name}?`}
            lead="Its folder is removed from the writing repository in one commit. Git keeps the history, so it can be brought back."
            body={[]}
            action="Delete book"
            typeToConfirm={head.book}
            perform={async () => {
              await remover.submit({ intent: "delete", confirmed: "1" }, { method: "post" });
            }}
          />
        </Panel>
      ) : null}
    </div>
  );
}
