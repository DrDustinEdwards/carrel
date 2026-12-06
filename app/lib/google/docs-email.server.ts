// Mail about direct writes to a Google Doc: the setting (each write, a daily summary, or off), the email for one write and the
// nightly digest. It reads and writes the doc_edits ledger and sends mail; it never talks to the Docs API, and docs-write.server.ts
// (which makes the writes) calls it, never the reverse.

import { logEvent } from "@dustinedwards/site-runtime/log";
import { and, eq, gte, inArray, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { aiSettings, docEdits, manuscripts } from "~/db/schema";
import { emailDustin } from "~/lib/ai.server";
import { carrelOrigin } from "~/lib/mcp/server";
import { requireOwner, type Viewer } from "~/lib/people.server";

/** Sends one email about these doc_edits rows and records on each whether it went. */
export async function emailWrites(
  env: Env,
  ids: number[],
  mail: { subject: string; text: string },
): Promise<boolean> {
  const d = drizzle(env.DB);
  const error = await emailDustin(env, mail);
  if (error) {
    logEvent("docs.email-failed", { ids: ids.join(","), error }, { level: "error" });
    await d.update(docEdits).set({ emailError: error }).where(inArray(docEdits.id, ids));
    return false;
  }
  await d
    .update(docEdits)
    .set({ emailedAt: new Date().toISOString() })
    .where(inArray(docEdits.id, ids));
  return true;
}

const DOCS_EMAIL = ["each", "daily", "off"] as const;
export type DocsEmail = (typeof DOCS_EMAIL)[number];

/** The Docs email setting, kept in the AI settings row beside the engine settings. */
export async function readDocsEmail(db: D1Database): Promise<DocsEmail> {
  const row = await drizzle(db).select().from(aiSettings).where(eq(aiSettings.id, 1)).get();
  try {
    const value = row ? (JSON.parse(row.json) as { docsEmail?: unknown }).docsEmail : undefined;
    return DOCS_EMAIL.includes(value as DocsEmail) ? (value as DocsEmail) : "each";
  } catch {
    return "each";
  }
}

export async function saveDocsEmail(db: D1Database, viewer: Viewer, value: string): Promise<void> {
  requireOwner(viewer);
  if (!DOCS_EMAIL.includes(value as DocsEmail)) throw new Response("Bad request", { status: 400 });
  const row = await drizzle(db).select().from(aiSettings).where(eq(aiSettings.id, 1)).get();
  let saved: Record<string, unknown> = {};
  try {
    saved = row ? (JSON.parse(row.json) as Record<string, unknown>) : {};
  } catch {
    /* an unreadable row starts over, as readAiSettings does */
  }
  const json = JSON.stringify({ ...saved, docsEmail: value });
  await drizzle(db)
    .insert(aiSettings)
    .values({ id: 1, json })
    .onConflictDoUpdate({ target: aiSettings.id, set: { json } });
}

/**
 * The nightly summary when the setting is "daily": one email listing the direct writes of the last two days that no
 * email has covered. Nothing to say sends nothing.
 */
export async function emailDocsDigest(env: Env, now = new Date()): Promise<{ sent: number }> {
  if ((await readDocsEmail(env.DB)) !== "daily") return { sent: 0 };
  const since = new Date(now.getTime() - 2 * 86_400_000).toISOString();
  const rows = await drizzle(env.DB)
    .select({
      id: docEdits.id,
      client: docEdits.client,
      kind: docEdits.kind,
      reason: docEdits.reason,
      createdAt: docEdits.createdAt,
      name: manuscripts.name,
      link: manuscripts.webViewLink,
    })
    .from(docEdits)
    .leftJoin(manuscripts, eq(manuscripts.fileId, docEdits.fileId))
    .where(
      and(
        inArray(docEdits.kind, ["write", "undo"]),
        isNull(docEdits.emailedAt),
        gte(docEdits.createdAt, since),
      ),
    )
    .orderBy(docEdits.id)
    .all();
  if (rows.length === 0) return { sent: 0 };
  await emailWrites(
    env,
    rows.map((r) => r.id),
    {
      subject: `Carrel: ${rows.length} direct write${rows.length === 1 ? "" : "s"} in your Google Docs`,
      text: [
        ...rows.map(
          (r) =>
            `${r.id} ${r.createdAt.slice(0, 16).replace("T", " ")} UTC: ${r.client} ${r.kind === "undo" ? "took back a write" : "wrote"} in ${r.name ?? "a Doc"}: ${r.reason}${r.link ? ` (${r.link})` : ""}`,
        ),
        "",
        `Take one back: ask any AI connected to Carrel to undo it by its id, or open ${carrelOrigin(env)}/manuscripts/activity.`,
        "",
      ].join("\n"),
    },
  );
  return { sent: rows.length };
}
