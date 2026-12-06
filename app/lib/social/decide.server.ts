// A person's decision on a social post: approve, reject, post by hand, edit or acknowledge. Each change is
// conditional on the post still being as it was read, so a send that began meanwhile has the last word.

import { and, eq, inArray, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { SQL } from "drizzle-orm";

import { socialAccounts, socialEvents, socialPosts } from "~/db/schema";
import { requireOwner, type Viewer } from "~/lib/people.server";
import { packExcerpts } from "~/lib/voice.server";

import { lintPost } from "./lint";

export async function excerptsFor(db: D1Database, eventId: number): Promise<string[]> {
  const event = await drizzle(db)
    .select({ projectId: socialEvents.projectId })
    .from(socialEvents)
    .where(eq(socialEvents.id, eventId))
    .get();
  return event ? packExcerpts(db, event.projectId) : [];
}

export async function decidePost(
  db: D1Database,
  viewer: Viewer,
  id: number,
  decision:
    | { action: "approve" | "reject" | "by-hand" | "acknowledge" }
    | { action: "edit"; text: string },
  now = new Date(),
) {
  requireOwner(viewer);
  const d = drizzle(db);
  const row = await d
    .select({ post: socialPosts, account: socialAccounts })
    .from(socialPosts)
    .innerJoin(socialAccounts, eq(socialAccounts.id, socialPosts.accountId))
    .where(eq(socialPosts.id, id))
    .get();
  if (!row) throw new Response("Not found", { status: 404 });
  const { post, account } = row;
  const open = ["held", "awaiting"].includes(post.status);
  switch (decision.action) {
    case "approve":
      // A held post is approved only once its text passes the lint (edit it first).
      if (post.status !== "awaiting")
        return {
          ok: false as const,
          error:
            post.status === "held"
              ? "Edit the post until the lint passes, then approve it."
              : "Only a post awaiting approval can be approved.",
        };
      await updatePost(db, id, { status: "queued", approvedBy: viewer.id });
      return { ok: true as const };
    case "reject":
      if (!open && post.status !== "queued")
        return { ok: false as const, error: "Only a post that has not gone out can be rejected." };
      // Only a post no send has claimed (a claimed one has sent_at set): a send that began since the read above has the
      // last word, so a reject cannot land after it and be written over by "sent".
      if (
        !(
          await updatePost(
            db,
            id,
            { status: "rejected", approvedBy: viewer.id },
            and(
              inArray(socialPosts.status, ["held", "awaiting", "queued"]),
              isNull(socialPosts.sentAt),
            ),
          ).run()
        ).meta.changes
      )
        return { ok: false as const, error: "That post is already being sent or has gone out." };
      return { ok: true as const };
    case "by-hand":
      // The personal account's free path: Dustin copies the text and posts it himself.
      if (!open)
        return {
          ok: false as const,
          error: "Only a post that has not gone out can be posted by hand.",
        };
      await updatePost(db, id, {
        status: "by-hand",
        approvedBy: viewer.id,
        sentAt: now.toISOString(),
      });
      return { ok: true as const };
    case "edit": {
      if (!open)
        return { ok: false as const, error: "Only a held or awaiting post can be edited." };
      const findings = lintPost(
        decision.text,
        account.platform,
        await excerptsFor(db, post.eventId),
      );
      await updatePost(db, id, {
        text: decision.text.trim(),
        lint: JSON.stringify(findings),
        status: findings.length ? "held" : "awaiting",
      });
      return { ok: true as const, findings };
    }
    case "acknowledge":
      if (post.source !== "template")
        return { ok: false as const, error: "Only a template post has an alert to acknowledge." };
      await updatePost(db, id, { acknowledgedAt: now.toISOString() });
      return { ok: true as const };
  }
}

export const updatePost = (
  db: D1Database,
  id: number,
  set: Partial<typeof socialPosts.$inferInsert>,
  /** A condition the row must still meet: a change made from an older read must not overwrite a newer one. */
  also?: SQL,
) =>
  drizzle(db)
    .update(socialPosts)
    .set(set)
    .where(also ? and(eq(socialPosts.id, id), also) : eq(socialPosts.id, id));
