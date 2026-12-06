// A section of the harness seed: books.

import { createBook } from "~/lib/book-project.server";
import { refreshBook, requireBookProject, saveBookAiDraft } from "~/lib/books.server";
import { autosave } from "~/lib/content.server";
import { refreshManuscripts } from "~/lib/google/drive.server";
import { novelsRepo } from "~/lib/novels/repo.server";
import { BASELINE } from "../fixtures/voice";
import { BOOK, HEADER, planned, SCENE_ONE, SCENE_TWO, SCENE_THREE } from "./seed-fixtures";
import type { Seed } from "./seed-setup";
import type { seedPosts } from "./seed-posts";
import type { seedCommunity } from "./seed-community";
import type { seedDrafts } from "./seed-drafts";

export async function seedBooks(
  s: Seed &
    Awaited<ReturnType<typeof seedPosts>> &
    Awaited<ReturnType<typeof seedCommunity>> &
    Awaited<ReturnType<typeof seedDrafts>>,
) {
  const {
    db,
    gh,
    google,

    env,

    rosa,
    share,
    owner,

    claude,
  } = s;
  // Books, indexed from the fake writing repository.
  gh.files.clear();
  const put = async (path: string, source: string) => {
    await gh.commitElsewhere(path, source);
  };
  await put(
    `${BOOK}/book.md`,
    "---\ntitle: The Paluxy Portal\nauthor: Dustin Edwards\nlanguage: en\ntarget: 90000\ndeadline: 2027-06-30\n---\n",
  );
  await put(
    `${BOOK}/bible/characters/nell.md`,
    "---\nname: Nell Okafor\naliases: [Nell]\nborn: 1986-05-02\n---\nA surveyor who grew up two ranches over. Notices what is missing from a room.\n",
  );
  await put(
    `${BOOK}/bible/characters/wade.md`,
    "---\nname: Wade Pruitt\naliases: [Wade]\nborn: 1996-02-11\n---\nBought the Harlan place from the bank in February. Keeps his own counsel.\n",
  );
  await put(
    `${BOOK}/bible/places/harlan-place.md`,
    "---\nname: Harlan place\n---\nA ranch house back in the live oaks, porch sagging at the east corner.\n",
  );
  await put(
    `${BOOK}/bible/places/low-water-crossing.md`,
    "---\nname: Low-water crossing\n---\nWhere the county road dips through the creek. It floods in April.\n",
  );
  await put(
    `${BOOK}/bible/rules/no-phones.md`,
    "---\nname: No phones past the ridge\nforbidden: [phone rang]\n---\nThere is no signal past the ridge, and the story never pretends otherwise.\n",
  );
  // The gate has a history: a first pass committed elsewhere, then the revision.
  await put(
    `${BOOK}/chapters/01-arrival/01-the-gate.md`,
    planned(
      SCENE_ONE.split("\n\n").slice(0, 2).join("\n\n") + "\n",
      "First draft",
      "Nell is let in past the locked gate",
      1500,
    ),
  );
  await put(
    `${BOOK}/chapters/01-arrival/01-the-gate.md`,
    planned(SCENE_ONE, "Revised", "Nell is let in past the locked gate", 1500),
  );
  await put(
    `${BOOK}/chapters/01-arrival/02-supper.md`,
    planned(SCENE_TWO, "First draft", "Supper, and what Wade will not say", 1500),
  );
  await put(`${BOOK}/chapters/02-the-crossing/01-the-chain.md`, SCENE_THREE);
  await put(`${BOOK}/outline/plan.md`, "# Plan\n\nThree acts. The river is the clock.\n");
  await put("shared/voice/dustin.md", BASELINE.join("\n\n"));
  await createBook(db, owner, { name: "The Paluxy Portal", folder: BOOK });
  await createBook(db, owner, { name: "Salt Roads", folder: "salt-roads" });
  const bookPr = await requireBookProject(db, owner, BOOK, "read");
  await refreshBook(db, novelsRepo(env, gh.fetch), bookPr);
  const rosaBook = (await db
    .prepare("SELECT id FROM projects WHERE slug = ?")
    .bind(BOOK)
    .first<{ id: number }>())!.id;
  await share(rosaBook, rosa, "editor");
  // An AI draft beside the gate, never committed, for the history page's comparison.
  await saveBookAiDraft(db, bookPr, claude, "chapters/01-arrival/01-the-gate.md", {
    source: planned(SCENE_ONE, "Revised", "Nell is let in past the locked gate", 1500).replace(
      /\n\n([^\n]+)\n?$/,
      "\n\nThe gate gave on the third try, and Wade did not look up.\n",
    ),
    note: "A shorter close, for you to take or leave.",
  });
  // Dustin's last few days of typed words, and his goal: 500 a day, every day.
  const ownerId = owner.id;
  const DAY_MS = 86_400_000;
  const saves: [number, number, number][] = [
    [4, 610, 40],
    [3, 540, 0],
    [2, 720, 90],
    [1, 505, 0],
    [0, 220, 15],
  ];
  for (const [ago, typed, removed] of saves) {
    await db
      .prepare(
        "INSERT INTO authorship (id, project_id, path, person_id, client, words_added, words_removed, version_before, version_after, commit_sha, created_at, words_typed) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, 'harness', 'harness', ?, ?)",
      )
      .bind(
        `harness-${ago}`,
        rosaBook,
        "chapters/01-arrival/02-supper.md",
        ownerId,
        typed,
        removed,
        new Date(Date.now() - ago * DAY_MS).toISOString(),
        typed,
      )
      .run();
  }
  await db
    .prepare(
      "INSERT INTO writing_goals (project_id, person_id, mode, daily_target, writing_days, allow_negative) VALUES (?, ?, 'daily', 500, '0123456', 0)",
    )
    .bind(rosaBook, ownerId)
    .run();
  await autosave(db, bookPr, owner, "chapters/02-the-crossing/02-the-bank.md", {
    source:
      HEADER(
        "Wade",
        "2024-04-13",
        "Low-water crossing",
        ["Wade"],
        "get the truck out",
        "the current",
        "he waits",
      ) + "The water had dropped a hand's width by noon.\n",
    baseVersion: null,
  });

  await refreshManuscripts(env, google.fetch);
}
