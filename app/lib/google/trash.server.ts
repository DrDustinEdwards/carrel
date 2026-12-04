// Trashing what Carrel made in Dustin's Drive, on his ask: a Doc in "Made in Carrel", or that folder itself. Through
// his drive.file grant, which reaches only what Carrel made, and only Drive's trash, so he can restore it there.

import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

import { googleTokens, manuscripts } from "~/db/schema";
import { AiRefusal, emailDustin, type AiSession } from "~/lib/ai.server";
import { publishedByLine } from "~/lib/ai-publish.server";
import { requireOwner } from "~/lib/people.server";
import { timedFetch } from "@dustinedwards/site-runtime/http";

import { CARREL_FOLDER } from "./drive.server";
import { userAccessToken } from "./oauth.server";

const DRIVE = "https://www.googleapis.com/drive/v3/files";
const DRIVE_TRASH = "https://drive.google.com/drive/trash";

/**
 * Moves one thing Carrel made to Drive's trash: the Doc `docId` when the index has it in Carrel's folder, or the folder
 * itself (and with it every Doc in it). It leaves the index at once and Dustin is emailed where to restore it.
 */
export async function trashCarrelFile(
  env: Env,
  session: AiSession,
  target: { docId: string } | { folder: true },
  fetcher: typeof fetch = timedFetch,
) {
  const { viewer } = session;
  requireOwner(viewer);
  const d = drizzle(env.DB);
  let fileId: string;
  if ("folder" in target) {
    const row = await d
      .select({ folderId: googleTokens.folderId })
      .from(googleTokens)
      .where(eq(googleTokens.personId, viewer.id))
      .get();
    if (!row?.folderId) throw new AiRefusal(`Carrel has no "${CARREL_FOLDER}" folder to trash.`);
    fileId = row.folderId;
  } else {
    const made = await d
      .select({ fileId: manuscripts.fileId })
      .from(manuscripts)
      .where(and(eq(manuscripts.fileId, target.docId), eq(manuscripts.folder, CARREL_FOLDER)))
      .get();
    if (!made)
      throw new AiRefusal(
        `Only a Doc in "${CARREL_FOLDER}" can be trashed; ${target.docId} is not one.`,
      );
    fileId = made.fileId;
  }

  const token = await userAccessToken(env, viewer.id, fetcher);
  const res = await fetcher(`${DRIVE}/${encodeURIComponent(fileId)}?fields=id,name`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ trashed: true }),
  });
  if (!res.ok) throw new AiRefusal(`Google did not trash it (${res.status}).`);
  const { name } = (await res.json()) as { name?: string };

  if ("folder" in target) {
    await d
      .update(googleTokens)
      .set({ folderId: null })
      .where(eq(googleTokens.personId, viewer.id));
    await d.delete(manuscripts).where(eq(manuscripts.folder, CARREL_FOLDER));
  } else await d.delete(manuscripts).where(eq(manuscripts.fileId, fileId));

  const title = name || fileId;
  const emailed =
    (await emailDustin(env, {
      subject: `Carrel: ${session.client} trashed "${title}" in Google Drive`,
      text: [
        publishedByLine(session.client, viewer.name, "Trashed"),
        "",
        `${title} is in Google Drive's trash for 30 days. Restore it there: ${DRIVE_TRASH}`,
        "",
      ].join("\n"),
    })) === null;
  return { trashed: true, fileId, name: title, dustinEmailed: emailed };
}
