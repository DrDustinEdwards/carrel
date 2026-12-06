// The authorship record as a readable report: who changed what, person or AI
// client, with the words each change added and removed. Anyone who can read the book can read it.

import { attachmentResponse } from "@dustinedwards/site-runtime/r2-object";

import { authorshipRecord, authorshipReport } from "~/lib/book-authorship.server";
import { requireBookProject } from "~/lib/books.server";
import { getEnv, getViewer } from "~/lib/context";

import type { Route } from "./+types/book.authorship";

export async function loader({ params, context }: Route.LoaderArgs) {
  const env = getEnv(context);
  const project = await requireBookProject(env.DB, getViewer(context), params.project, "read");
  const report = authorshipReport(project, await authorshipRecord(env.DB, project));
  return attachmentResponse(report, {
    filename: `${project.book}-authorship.md`,
    type: "text/markdown; charset=utf-8",
  });
}
