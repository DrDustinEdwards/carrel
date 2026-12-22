// One chapter: its scenes in order with their headers and Dustin's beats, and the chapter's text read
// straight through, as the index last had it from Git.

import { Form, redirect, useNavigation } from "react-router";
import { markup } from "capsomer/behavior/trusted-html";
import { routerRenderLink } from "capsomer/react/link";
import { Alert, Banner } from "capsomer/react/banner";
import { Button } from "capsomer/react/button";
import { InlineAddForm } from "capsomer/react/inline-add-form";
import { Field } from "capsomer/react/field";
import { Panel } from "capsomer/react/panel";
import { Row, RowList } from "capsomer/react/row-list";
import { Status } from "capsomer/react/status";
import { PageHead } from "capsomer/react/page-head";

import { indexedFile, listFiles, listFindings, requireBookProject } from "~/lib/books.server";
import { getEnv, getViewer } from "~/lib/context";
import { foxingChapter, sendChapter } from "~/lib/foxing-release.server";
import { blocksToHtml, parseProse } from "~/lib/novels/export";
import { parseFile } from "~/lib/novels/frontmatter";
import { slugify } from "@drdustinedwards/site-helpers/slug";
import {
  chapterOf,
  nextNumbered,
  readingOrder,
  nameFromFile,
  titleFromSegment,
} from "~/lib/novels/layout";
import { can } from "~/lib/roles";
import { readForm } from "~/lib/form.server";

import type { Route } from "./+types/book.chapter";
import { plural } from "@drdustinedwards/site-helpers/text";
import "capsomer/prose.css";

export function meta({ loaderData: data }: Route.MetaArgs) {
  return [
    {
      title: data ? `${data.chapter.title} · ${data.project.name} · Carrel` : "Carrel",
    },
  ];
}

export async function loader({ params, context }: Route.LoaderArgs) {
  const env = getEnv(context);
  const project = await requireBookProject(env.DB, getViewer(context), params.project, "read");
  const files = readingOrder(await listFiles(env.DB, project)).filter(
    (f) => chapterOf(f.path) === params.chapter,
  );
  if (files.length === 0) throw new Response("Not found", { status: 404 });
  const open = await listFindings(env.DB, project, { status: "open" });

  const scenes = await Promise.all(
    files.map(async (f) => {
      const source = (await indexedFile(env.DB, project, f.path))?.source ?? "";
      const header = f.meta.kind === "scene" ? f.meta.header : null;
      return {
        path: f.path,
        name: nameFromFile(f.path),
        header,
        words: f.words,
        flags: open.filter((o) => o.path === f.path).length,
        // Escaped by blocksToHtml: scene text is never trusted as markup.
        html: blocksToHtml(parseProse(parseFile(source).body)),
      };
    }),
  );
  return {
    project: { slug: project.slug, name: project.name },
    chapter: { slug: params.chapter, title: titleFromSegment(params.chapter) },
    canEdit: can(project.role, "edit"),
    foxing: can(project.role, "send_external")
      ? await foxingChapter(env.DB, project, params.chapter)
      : null,
    scenes,
  };
}

export async function action({ params, request, context }: Route.ActionArgs) {
  const env = getEnv(context);
  const project = await requireBookProject(env.DB, getViewer(context), params.project, "edit");
  const form = await readForm(request);
  if (form.get("intent") === "foxing") {
    const sent = await sendChapter(
      env,
      project,
      params.chapter,
      form.get("ready") === "on" ? "ready" : "draft",
    );
    return sent.ok ? { sent: true, error: null } : { sent: false, error: sent.error };
  }
  const slug = slugify(String(form.get("name") ?? ""), {
    max: 60,
  });
  if (!slug)
    return {
      sent: false,
      error: "Give the scene a name with at least one letter or digit.",
    };
  const scenes = (await listFiles(env.DB, project))
    .filter((f) => chapterOf(f.path) === params.chapter)
    .map((f) => f.path.split("/")[2]!.replace(/\.md$/, ""));
  return redirect(
    `/b/${project.slug}/f/chapters/${params.chapter}/${nextNumbered(scenes, slug)}.md`,
  );
}

type Header = NonNullable<Route.ComponentProps["loaderData"]["scenes"][number]["header"]>;

/** A scene's header under its name: the short facts as one wrapping row, then goal, conflict and
 * outcome each on a line. Only what the header has is shown. */
function SceneFacts({ header }: { header: Header }) {
  const short = [
    ["Point of view", header.pov],
    ["Date", header.date ? `${header.date}${header.flashback ? " (flashback)" : ""}` : ""],
    ["Location", header.location],
    ["Present", header.characters.join(", ")],
  ].filter(([, v]) => v);
  const long = [
    ["Goal", header.goal],
    ["Conflict", header.conflict],
    ["Outcome", header.outcome],
  ].filter(([, v]) => v);
  if (short.length + long.length === 0) return <span className="cap-muted">No header yet.</span>;
  return (
    <span className="app-scene-header">
      {short.length ? (
        <span className="app-scene-facts">
          {short.map(([k, v]) => (
            <span key={k} className="app-scene-fact">
              <b>{k}</b> {v}
            </span>
          ))}
        </span>
      ) : null}
      {long.map(([k, v]) => (
        <span key={k} className="app-scene-line">
          <b>{k}</b> {v}
        </span>
      ))}
    </span>
  );
}

export default function Chapter({ loaderData, actionData }: Route.ComponentProps) {
  const { project, chapter, canEdit, foxing, scenes } = loaderData;
  const base = `/b/${project.slug}`;
  const sending = useNavigation().formData?.get("intent") === "foxing";
  return (
    <div className="cap-admin-page">
      <PageHead
        renderLink={routerRenderLink}
        crumbs={[{ label: project.name, href: base }, { label: chapter.title }]}
        title={chapter.title}
      />
      <div className="cap-cluster" data-gap="3">
        <span>{plural(scenes.length, "scene")}</span>
        <span>{scenes.reduce((n, s) => n + s.words, 0).toLocaleString()} words</span>
        {foxing ? (
          <Form method="post" className="cap-cluster" data-gap="3">
            <input type="hidden" name="intent" value="foxing" />
            <span className="cap-muted">
              {foxing.sentAt
                ? `On Foxing: version ${foxing.version}, ${foxing.status === "ready" ? "ready for readers" : "a draft"}${foxing.changed ? ", changed here since" : ""}`
                : "Not on Foxing yet"}
            </span>
            <label className="cap-cluster" data-gap="2">
              <input type="checkbox" name="ready" defaultChecked={foxing.status === "ready"} />
              Ready for readers
            </label>
            <Button type="submit" pending={sending}>
              Send to Foxing
            </Button>
          </Form>
        ) : null}
      </div>

      {actionData?.error ? <Alert tone="crit">{actionData.error}</Alert> : null}
      {actionData?.sent ? <Banner tone="ok">Sent to Foxing.</Banner> : null}

      <div className="cap-panes app-chapter-split" data-flip>
        <Panel
          title="Scenes"
          count={scenes.length}
          flush
          footer={
            canEdit ? (
              <InlineAddForm Form={Form} submit="Start it">
                <Field label="New scene">
                  <input className="cap-input" name="name" required autoComplete="off" />
                </Field>
              </InlineAddForm>
            ) : undefined
          }
        >
          <RowList label="Scenes">
            {scenes.map((s) => (
              <Row
                key={s.path}
                title={s.name}
                href={`${base}/f/${s.path}`}
                renderLink={routerRenderLink}
                status={s.flags ? <Status tone="warn">{s.flags} flagged</Status> : undefined}
                detail={s.header ? <SceneFacts header={s.header} /> : undefined}
                meta={<span className="cap-num">{s.words.toLocaleString()} words</span>}
              />
            ))}
          </RowList>
        </Panel>

        <Panel title="The chapter, read through" headingId="text-heading">
          <div data-context="prose" className="app-reading">
            {scenes.map((s, i) => (
              <div key={s.path}>
                {i > 0 ? (
                  <p className="app-scene-break" aria-hidden="true">
                    * * *
                  </p>
                ) : null}
                <div dangerouslySetInnerHTML={markup(s.html)} />
              </div>
            ))}
          </div>
        </Panel>
      </div>
    </div>
  );
}
