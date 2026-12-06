// Live co-editing (ruling point 3, build step 10): several people in one file through its room
// (workers/doc-room.ts, on site-runtime ./doc-room). Each person here is a real Yjs client on a real WebSocket into the room, as a
// browser is. What is checked is what would cost work if it broke: the shared copy saves byte for
// byte, one person's change reaches the other, a save writes the room's text with everyone credited,
// a coauthor who suggests cannot change the text itself, and comments go to everyone.

import { EditorState } from "@tiptap/pm/state";
import { enableSuggestChanges } from "@handlewithcare/prosemirror-suggest-changes";
import { initProseMirrorDoc, prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import {
  FRAGMENT,
  listSuggestions,
  loadMarkdown,
  patchMarkdown,
  roomMarkdown,
  roomSchema,
  settle,
  suggestingDispatch,
  suggestionPlugins,
} from "capsomer/behavior/collab-editor";
import type { RoomViewer, ServerMessage } from "@dustinedwards/site-runtime/doc-room";
import { mergeRoom, openRoom, roomWork, saveRoom } from "~/lib/rooms.server";
import { ROLE_RECHECK_MS } from "../workers/doc-room";

import { addPerson, addProject, resetDb, share, testEnv } from "./env";
import { join } from "./room";
import { viewerFor } from "./site";

const corpus = import.meta.glob("./fixtures/markdown/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

let projectId: number;
let ids: { owner: number; editor: number; reader: number };
let n = 0;
const item = () => `post-${Date.now()}-${n++}`;

beforeEach(async () => {
  await resetDb();
  ids = {
    owner: await addPerson("owner@test.invalid", { owner: true }),
    editor: await addPerson("editor@test.invalid"),
    reader: await addPerson("reader@test.invalid"),
  };
  projectId = await addProject("de-info", "dustinedwards");
  await share(projectId, ids.editor, "editor");
  await share(projectId, ids.reader, "reader");
});

const project = (role: "owner" | "editor" | "reader") => ({ id: projectId, role });

const as = (
  id: number,
  name: string,
  role: "owner" | "editor" | "reader",
  access: RoomViewer["access"],
): RoomViewer => ({ id, name, access, ...(role === "owner" ? { deletesAny: true } : {}) });

/** An edit made the way an editor makes it: a ProseMirror change written into the shared fragment. */
function edit(doc: Y.Doc, change: (state: EditorState) => EditorState) {
  const fragment = doc.getXmlFragment(FRAGMENT);
  const { doc: pm } = initProseMirrorDoc(fragment, roomSchema());
  const next = change(EditorState.create({ doc: pm, plugins: suggestionPlugins() }));
  // One transaction, one update, as the editor's binding sends it.
  doc.transact(() => prosemirrorToYXmlFragment(next.doc, fragment));
}

const typeAtEnd = (text: string) => (state: EditorState) =>
  state.apply(state.tr.insertText(text, state.doc.child(0).nodeSize - 1));

/** A suggestion typed at the end of the first paragraph by person `by`, as their editor in suggest mode sends it. */
function suggestAtEnd(doc: Y.Doc, by: number, text: string) {
  const suggest = suggestingDispatch({ by: String(by), clientId: doc.clientID, round: () => null });
  edit(doc, (start) => {
    let on = start;
    enableSuggestChanges(on, (tr) => (on = on.apply(tr)));
    return on.apply(suggest(on, on.tr.insertText(text, on.doc.child(0).nodeSize - 1)));
  });
}

/** A new post's room, opened by the Owner on "The cat sat."; its item id. */
async function catRoom() {
  const itemId = item();
  await openRoom(testEnv, project("owner"), await viewerFor("owner@test.invalid"), itemId, {
    dialect: "site",
    current: { source: "The cat sat.\n", version: "v1" },
  });
  return itemId;
}

describe("the shared copy", () => {
  for (const [name, source] of Object.entries(corpus)) {
    it(`PLANT: gives back ${name.replace("./fixtures/markdown/", "")} byte for byte after a trip through Yjs, for a site and for a book`, () => {
      for (const dialect of ["site", "plain"] as const) {
        const room = new Y.Doc();
        loadMarkdown(room, { markdown: source, version: "v1", dialect });
        const copy = new Y.Doc();
        Y.applyUpdate(copy, Y.encodeStateAsUpdate(room));
        expect(roomMarkdown(copy)).toBe(source);
      }
    });
  }
});

describe("a room", () => {
  it("carries one person's change to the other, and a save writes the room's text with both credited", async () => {
    const itemId = item();
    const owner = await viewerFor("owner@test.invalid");
    const opened = await openRoom(testEnv, project("owner"), owner, itemId, {
      dialect: "site",
      current: { source: "First line.\n\nSecond line.\n", version: "v1" },
    });
    expect(opened).toMatchObject({
      source: "First line.\n\nSecond line.\n",
      version: "v1",
      unsaved: false,
      behind: false,
    });

    const a = await join(projectId, itemId, as(ids.owner, "owner", "owner", "edit"));
    const b = await join(projectId, itemId, as(ids.editor, "editor", "editor", "edit"));
    edit(a.doc, typeAtEnd(" More."));
    await a.flush();
    edit(b.doc, (s) => s.apply(s.tr.insertText("Now ", s.doc.child(0).nodeSize + 1)));
    await b.flush();
    await a.flush();
    // Both see both changes, and the untouched bytes of the file are untouched.
    expect(roomMarkdown(a.doc)).toBe("First line. More.\n\nNow Second line.\n");
    expect(roomMarkdown(b.doc)).toBe(roomMarkdown(a.doc));
    const sent: { source: string; version: string | null }[] = [];
    const saved = await saveRoom(
      testEnv,
      project("owner"),
      owner,
      itemId,
      async (source, expectedVersion) => {
        sent.push({ source, version: expectedVersion });
        return { ok: true as const, version: "v2", changeId: "change-1" };
      },
    );
    expect(saved.ok).toBe(true);
    expect(sent).toEqual([{ source: "First line. More.\n\nNow Second line.\n", version: "v1" }]);
    const credited = await testEnv.DB.prepare(
      "SELECT person_id FROM change_contributors WHERE change_id = 'change-1' ORDER BY person_id",
    ).all<{ person_id: number }>();
    expect(credited.results.map((r) => r.person_id)).toEqual(
      [ids.owner, ids.editor].sort((x, y) => x - y),
    );

    // The room now starts from the saved version; nothing reads as unsaved, and the backup copy has it.
    const again = await openRoom(testEnv, project("owner"), owner, itemId, {
      dialect: "site",
      current: { source: "First line. More.\n\nNow Second line.\n", version: "v2" },
    });
    expect(again).toMatchObject({ version: "v2", unsaved: false, behind: false });
    const mirror = await testEnv.DB.prepare(
      "SELECT source, base_version FROM rooms WHERE item_id = ?",
    )
      .bind(itemId)
      .first();
    expect(mirror).toEqual({
      source: "First line. More.\n\nNow Second line.\n",
      base_version: "v2",
    });
    // An editor's change past a suggestion's 256 KiB cap (a long paste, an offline catch-up) still lands:
    // only a suggester's is held to it.
    edit(b.doc, typeAtEnd("x".repeat(300 * 1024)));
    await b.flush();
    await a.flush();
    expect(b.said.some((m) => m.t === "refused")).toBe(false);
    expect(roomMarkdown(a.doc)).toBe(roomMarkdown(b.doc));
    a.close();
    b.close();
  });

  it("follows the site's newer version when nothing is unsaved, and says it is behind when something is", async () => {
    const itemId = item();
    const owner = await viewerFor("owner@test.invalid");
    await openRoom(testEnv, project("owner"), owner, itemId, {
      dialect: "site",
      current: { source: "One.\n", version: "v1" },
    });
    const followed = await openRoom(testEnv, project("owner"), owner, itemId, {
      dialect: "site",
      current: { source: "One, from the AI door.\n", version: "v2" },
    });
    expect(followed).toMatchObject({
      source: "One, from the AI door.\n",
      version: "v2",
      behind: false,
    });

    const a = await join(projectId, itemId, as(ids.owner, "owner", "owner", "edit"));
    edit(a.doc, typeAtEnd(" Mine."));
    await a.flush();
    const behind = await openRoom(testEnv, project("owner"), owner, itemId, {
      dialect: "site",
      current: { source: "Three.\n", version: "v3" },
    });
    expect(behind).toMatchObject({
      source: "One, from the AI door. Mine.\n",
      version: "v2",
      unsaved: true,
      behind: true,
    });

    // A merge read before someone typed again is refused, so their typing is not lost.
    const site = { source: "Three.\n", version: "v3" };
    const from = { markdown: behind!.source, version: behind!.version };
    edit(a.doc, typeAtEnd(" More."));
    await a.flush();
    expect(
      await mergeRoom(testEnv, project("owner"), owner, itemId, { from, site, merged: "x\n" }),
    ).toBe(false);
    // The merge of the room's text now stands on the site's version, still unsaved, so a save goes through.
    const now = { markdown: "One, from the AI door. Mine. More.\n", version: "v2" };
    const merged = "Three.\n\nOne, from the AI door. Mine. More.\n";
    expect(
      await mergeRoom(testEnv, project("owner"), owner, itemId, { from: now, site, merged }),
    ).toBe(true);
    expect(
      await openRoom(testEnv, project("owner"), owner, itemId, { dialect: "site", current: site }),
    ).toMatchObject({ source: merged, version: "v3", unsaved: true, behind: false });
    await expect(
      mergeRoom(testEnv, project("reader"), owner, itemId, { from: now, site, merged }),
    ).rejects.toMatchObject({ status: 403 });
    a.close();
  });

  it("starts from the opener's own earlier draft, which then lives in the room", async () => {
    const itemId = item();
    const owner = await viewerFor("owner@test.invalid");
    await testEnv.DB.prepare(
      "INSERT INTO drafts (project_id, item_id, person_id, source, base_version, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(projectId, itemId, ids.owner, "My draft.\n", "v1", "2026-10-29T00:00:00Z")
      .run();
    const opened = await openRoom(testEnv, project("owner"), owner, itemId, {
      dialect: "site",
      current: { source: "Site.\n", version: "v1" },
    });
    expect(opened).toMatchObject({ source: "My draft.\n", unsaved: true });
    expect(
      await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM drafts WHERE item_id = ?")
        .bind(itemId)
        .first("n"),
    ).toBe(0);
  });
});

describe("what a room holds that nobody saved", () => {
  it("PLANT: counts unsaved text and open suggestions, and nothing for a file no one opened", async () => {
    expect(await roomWork(testEnv, project("owner"), item())).toEqual({
      unsaved: false,
      suggestions: 0,
    });
    const itemId = await catRoom();
    expect(await roomWork(testEnv, project("owner"), itemId)).toEqual({
      unsaved: false,
      suggestions: 0,
    });

    const theirs = await join(projectId, itemId, as(ids.reader, "reader", "reader", "suggest"));
    suggestAtEnd(theirs.doc, ids.reader, " On the mat.");
    await theirs.flush();
    expect(await roomWork(testEnv, project("owner"), itemId)).toEqual({
      unsaved: false,
      suggestions: 1,
    });

    const owners = await join(projectId, itemId, as(ids.owner, "owner", "owner", "edit"));
    edit(owners.doc, typeAtEnd(" Purring."));
    await owners.flush();
    expect(await roomWork(testEnv, project("owner"), itemId)).toEqual({
      unsaved: true,
      suggestions: 1,
    });
    for (const c of [theirs, owners]) c.close();
  });
});

describe("a coauthor who suggests", () => {
  it("PLANT: cannot change the text itself, and their suggestion stays out of the save until accepted", async () => {
    const itemId = await catRoom();
    const coauthor = await join(projectId, itemId, as(ids.reader, "reader", "reader", "suggest"));
    const owners = await join(projectId, itemId, as(ids.owner, "owner", "owner", "edit"));

    // A plain edit is refused: the room keeps its text and tells the editor to load again.
    edit(coauthor.doc, typeAtEnd(" Plainly."));
    await coauthor.flush();
    expect(coauthor.said.some((m) => m.t === "refused")).toBe(true);
    await owners.flush();
    expect(roomMarkdown(owners.doc)).toBe("The cat sat.\n");

    // A suggestion goes through, marked as theirs, and a save leaves it out.
    const theirs = await join(projectId, itemId, as(ids.reader, "reader", "reader", "suggest"));
    suggestAtEnd(theirs.doc, ids.reader, " On the mat.");
    await theirs.flush();
    await owners.flush();
    expect(theirs.said.some((m) => m.t === "refused")).toBe(false);
    expect(roomMarkdown(owners.doc)).toBe("The cat sat.\n");
    const { doc: pm } = initProseMirrorDoc(owners.doc.getXmlFragment(FRAGMENT), roomSchema());
    expect(listSuggestions(pm).map((s) => ({ by: s.by, inserted: s.inserted }))).toEqual([
      { by: String(ids.reader), inserted: " On the mat." },
    ]);
    for (const c of [coauthor, theirs, owners]) c.close();
  });

  it("PLANT: cannot reword someone else's suggestion, even keeping its length", async () => {
    const itemId = await catRoom();
    const editors = await join(projectId, itemId, as(ids.editor, "editor", "editor", "suggest"));
    suggestAtEnd(editors.doc, ids.editor, " On the mat.");
    await editors.flush();

    // The Reader swaps one letter inside the Editor's suggestion: the same count, still marked as the Editor's.
    const reader = await join(projectId, itemId, as(ids.reader, "reader", "reader", "suggest"));
    edit(reader.doc, (state) => {
      const at = state.doc.textContent.indexOf("mat") + 1;
      return state.apply(state.tr.insertText("h", at, at + 1));
    });
    await reader.flush();
    expect(reader.said.some((m) => m.t === "refused")).toBe(true);
    const owners = await join(projectId, itemId, as(ids.owner, "owner", "owner", "edit"));
    await owners.flush();
    const { doc: pm } = initProseMirrorDoc(owners.doc.getXmlFragment(FRAGMENT), roomSchema());
    expect(listSuggestions(pm).map((s) => ({ by: s.by, inserted: s.inserted }))).toEqual([
      { by: String(ids.editor), inserted: " On the mat." },
    ]);
    for (const c of [editors, reader, owners]) c.close();
  });

  it("keeps each person's changes their own when one types against another's", () => {
    const schema = roomSchema();
    let state = EditorState.create({
      doc: schema.nodeFromJSON({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }],
      }),
      plugins: suggestionPlugins(),
    });
    enableSuggestChanges(state, (tr) => (state = state.apply(tr)));
    const reader = suggestingDispatch({ by: "3", clientId: 1, round: () => "r1" });
    const editor = suggestingDispatch({ by: "2", clientId: 2, round: () => null });
    state = state.apply(reader(state, state.tr.insertText(" there", 6)));
    state = state.apply(editor(state, state.tr.insertText(" friend", 12)));
    expect(listSuggestions(state.doc).map((s) => [s.by, s.inserted, s.round])).toEqual([
      ["3", " there", "r1"],
      ["2", " friend", null],
    ]);
    expect(settle(schema, state.doc.toJSON())).toEqual(
      schema
        .nodeFromJSON({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }],
        })
        .toJSON(),
    );
  });
});

describe("a person whose role changes while the file is open", () => {
  afterEach(() => vi.useRealTimers());

  it("PLANT: is closed out when removed, and has plain edits refused when made a Reader", async () => {
    const itemId = await catRoom();
    const owners = await join(projectId, itemId, as(ids.owner, "owner", "owner", "edit"));
    const editor = await join(projectId, itemId, as(ids.editor, "editor", "editor", "edit"));
    const reader = await join(projectId, itemId, as(ids.reader, "reader", "reader", "suggest"));

    await testEnv.DB.prepare(
      "UPDATE project_members SET role = 'reader' WHERE project_id = ? AND person_id = ?",
    )
      .bind(projectId, ids.editor)
      .run();
    await testEnv.DB.prepare("DELETE FROM project_members WHERE project_id = ? AND person_id = ?")
      .bind(projectId, ids.reader)
      .run();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + ROLE_RECHECK_MS + 1);

    reader.send({ t: "comment", body: "Still here?", anchor: null, quote: "" });
    for (let i = 0; i < 100 && reader.closed.code === undefined; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(reader.closed.code).toBe(4403);

    edit(editor.doc, typeAtEnd(" Plainly."));
    await editor.flush();
    expect(editor.said.some((m) => m.t === "refused")).toBe(true);
    await owners.flush();
    expect(roomMarkdown(owners.doc)).toBe("The cat sat.\n");
    expect(
      await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM comments WHERE item_id = ?")
        .bind(itemId)
        .first("n"),
    ).toBe(0);
    for (const c of [owners, editor]) c.close();
  });
});

describe("the Markdown view on a shared copy", () => {
  it("changes only the blocks typed in, keeps another's suggestion elsewhere, and refuses to type over one", () => {
    const room = new Y.Doc();
    loadMarkdown(room, {
      markdown: "---\ntitle: A\n---\n\nOne  *two*.\n\nThree.\n",
      version: "v1",
      dialect: "site",
    });
    edit(room, (start) => {
      let on = start;
      enableSuggestChanges(on, (tr) => (on = on.apply(tr)));
      const at = on.doc.child(0).nodeSize + on.doc.child(1).nodeSize + on.doc.child(2).nodeSize - 2;
      return on.apply(
        suggestingDispatch({ by: "3", clientId: 7, round: () => null })(
          on,
          on.tr.insertText(" Four.", at),
        ),
      );
    });
    expect(patchMarkdown(room, "---\ntitle: B\n---\n\nOne  *two*.\n\nThree.\n")).toEqual({
      ok: true,
      changed: true,
    });
    // The front matter changed; the paragraph's odd spacing and the suggestion are untouched.
    expect(roomMarkdown(room)).toBe("---\ntitle: B\n---\n\nOne  *two*.\n\nThree.\n");
    const { doc: pm } = initProseMirrorDoc(room.getXmlFragment(FRAGMENT), roomSchema());
    expect(listSuggestions(pm).map((x) => x.inserted)).toEqual([" Four."]);
    expect(patchMarkdown(room, "---\ntitle: B\n---\n\nOne  *two*.\n\nThree!\n")).toEqual({
      ok: false,
      reason: "suggestions",
    });
  });
});

describe("comments", () => {
  it("reach everyone in the room, and only the writer or someone who edits resolves a thread", async () => {
    const itemId = item();
    const owner = await viewerFor("owner@test.invalid");
    await openRoom(testEnv, project("owner"), owner, itemId, {
      dialect: "site",
      current: { source: "Text.\n", version: "v1" },
    });
    const coauthor = await join(projectId, itemId, as(ids.reader, "reader", "reader", "suggest"));
    const editor = await join(projectId, itemId, as(ids.editor, "editor", "editor", "edit"));
    editor.send({ t: "comment", body: "Is this right?", anchor: null, quote: "Text" });
    await editor.flush();
    await new Promise((r) => setTimeout(r, 50));
    const latest = () =>
      [...coauthor.said].reverse().find((m) => m.t === "comments") as
        | Extract<ServerMessage, { t: "comments" }>
        | undefined;
    expect(latest()?.comments.map((c) => [c.name, c.body, c.quote])).toEqual([
      ["editor", "Is this right?", "Text"],
    ]);

    const thread = latest()!.comments[0]!.id;
    coauthor.send({ t: "comment-resolve", id: thread, resolved: true });
    await coauthor.flush();
    await new Promise((r) => setTimeout(r, 50));
    expect(coauthor.said.some((m) => m.t === "error")).toBe(true);
    editor.send({ t: "comment-resolve", id: thread, resolved: true });
    await editor.flush();
    await new Promise((r) => setTimeout(r, 50));
    expect(latest()?.comments[0]?.resolvedAt).not.toBeNull();
    coauthor.close();
    editor.close();
  });
});
