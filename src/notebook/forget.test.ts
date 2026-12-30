import { afterEach, beforeEach, expect, test } from "bun:test";
import { withoutForeignKeys } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import type { Db, NotebookScope } from "../db";
import { applyForget, previewForget } from "./forget";
import {
  editNotebook,
  notebookChanges,
  readNotebook,
  searchNotebook,
  type NotebookOperation,
} from "./notebook";

let db: Db;
let close: () => Promise<void>;
let clock: number;
const scope: NotebookScope = { workspaceId: "ws", kind: "repository", id: "acme/app" };
const bad = { itemId: "bad" };

beforeEach(async () => {
  ({ db, close } = await tempStore());
  await withoutForeignKeys(db);
  clock = Date.parse("2027-01-01T12:00:00Z");
});
afterEach(() => close());

const actor = (itemId: string | null, actorId = "ann") => ({ itemId, actorId, now: ++clock });
async function edit(itemId: string, ...operations: NotebookOperation[]) {
  const result = await editNotebook(db, scope, operations, actor(itemId));
  if (!result.ok) throw new Error(result.reason);
  return result;
}
const add = (content: string) => ({ action: "add", content }) as const;
const patch = (old_text: string, content: string) =>
  ({ action: "patch", old_text, content }) as const;
const bodies = async () => (await readNotebook(db, scope, clock)).entries.map(({ body }) => body);

test("the preview tells an origin's own entries from shared and removed ones", async () => {
  await edit("bad", add("own"), add("extended"), add("dropped"));
  await edit("good", add("older"), add("untouched"));
  await edit("good", patch("extended", "extended by good"));
  await edit("bad", patch("own", "own again"), patch("older", "older, broken"));
  await edit("bad", patch("older, broken", "older, broken twice"));
  await edit("good", { action: "remove", old_text: "dropped" });
  const { entries } = await previewForget(db, scope, bad);
  expect(entries.map(({ body, lineage, earlier }) => [body, lineage, earlier]).toSorted()).toEqual([
    ["dropped", "removed", null],
    ["extended by good", "mixed", null],
    ["older, broken twice", "mixed", "older"],
    ["own again", "single", null],
  ]);
  const byPerson = await previewForget(db, scope, { actorId: "ann" });
  expect(byPerson.entries).toHaveLength(5);
  expect((await previewForget(db, { ...scope, id: "acme/other" }, bad)).entries).toEqual([]);
});

test("one choice that can't be applied leaves the whole notebook as it was", async () => {
  await edit("bad", add("own"), add("extended"));
  await edit("good", patch("extended", "extended by good"), add("other"));
  const { revision, entries } = await previewForget(db, scope, bad);
  const [own, extended] = ["own", "extended by good"].map(
    (body) => entries.find((entry) => entry.body === body)!.id,
  );
  const other = (await readNotebook(db, scope)).entries.find(({ body }) => body === "other")!.id;
  const before = await notebookChanges(db, scope);
  const remove = { id: own!, action: "remove" } as const;
  for (const second of [
    { id: extended!, action: "revert" },
    { id: other, action: "remove" },
    remove,
  ] as const) {
    const request = { by: bad, revision, entries: [remove, second] };
    expect(await applyForget(db, scope, request, actor(null))).toMatchObject({ ok: false });
  }
  expect(await notebookChanges(db, scope)).toEqual(before);
  const applied = await applyForget(
    db,
    scope,
    { by: bad, revision, entries: [remove] },
    actor(null, "bob"),
  );
  expect(applied).toMatchObject({
    ok: true,
    changes: [{ action: "remove", before: "own", itemId: null, actorId: "bob" }],
  });
  expect(await bodies()).toEqual(["extended by good", "other"]);
});

test("an expired entry is out of reads and search, and adding its text again renews it", async () => {
  await edit("a", {
    ...add("The beta flag is on"),
    expires_at: "2027-01-31",
    expires_note: "beta",
  });
  await edit("a", add("Durable fact"));
  const find = async () => (await searchNotebook(db, scope, "beta flag", clock)).entries.length;
  expect(await find()).toBe(1);
  clock = Date.parse("2027-02-01T00:00:00Z");
  expect(await bodies()).toEqual(["Durable fact"]);
  expect(await find()).toBe(0);
  const state = await readNotebook(db, scope, clock);
  expect([state.size, state.expired.length]).toEqual(["Durable fact".length, 1]);
  const gone = await editNotebook(db, scope, [patch("beta flag", "x")], actor("a"));
  expect(gone).toMatchObject({ ok: false, reason: "operation 1: old_text matches no entry" });
  const renewed = await edit("a", add("The beta flag is on"));
  expect(renewed.applied).toMatchObject([{ action: "add", duplicate: false }]);
  expect(renewed.changes).toMatchObject([{ action: "patch", afterMeta: { expiresAt: null } }]);
  expect(await bodies()).toEqual(["The beta flag is on", "Durable fact"]);
});

test.each([
  ["2027-02-31", "must be a date"],
  ["next week", "must be a date"],
  ["2027-05-01T10:00", "must be a date"],
  ["2026-12-31", "is in the past"],
])("an expiry of %s is refused", async (expires_at, reason) => {
  const result = await editNotebook(db, scope, [{ ...add("x"), expires_at }], actor("a"));
  expect(result).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
});
