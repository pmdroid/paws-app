import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Db } from "../db";
import { tempStore } from "../../test/pglite";
import {
  NOTEBOOK_LIMITS,
  editNotebook,
  notebookBriefEntries,
  notebookChanges,
  notebookScopeMatcher,
  rankNotebookMatches,
  readNotebook,
  renderNotebook,
  undoNotebookChange,
  type NotebookOperation,
  type NotebookScope,
} from "./index";

let db: Db;
let close: () => Promise<void>;

const repo: NotebookScope = { workspaceId: "w", kind: "repository", id: "o/r" };
const project: NotebookScope = { workspaceId: "w", kind: "project", id: "p" };
const user: NotebookScope = { workspaceId: "w", kind: "user", id: "u" };
let clock = 100;
const actor = () => ({ itemId: "item", actorId: "user", now: ++clock });

beforeEach(async () => {
  ({ db, close } = await tempStore());
  clock = 100;
});

afterEach(() => close());

const edit = (operations: NotebookOperation[], scope = repo) =>
  editNotebook(db, scope, operations, actor());

const bodies = async (scope = repo) => (await readNotebook(db, scope)).entries.map((e) => e.body);

test("add, patch and remove apply and each records a change", async () => {
  const added = await edit([
    { action: "add", content: "  run bun install first  " },
    { action: "add", content: "tests need PGlite" },
  ]);
  expect(added).toMatchObject({ ok: true, revision: 1, size: 38, limit: 48_000 });
  if (added.ok) expect(added.applied.map((a) => a.entryId)).toEqual(added.entries.map((e) => e.id));
  const edited = await edit([
    { action: "patch", old_text: "PGlite", content: "tests use PGlite, never Docker" },
    { action: "remove", old_text: "bun install" },
  ]);
  expect(edited).toMatchObject({ ok: true, revision: 2 });
  const changes = await notebookChanges(db, repo);
  expect(changes.map((c) => [c.action, c.itemId, c.actorId, c.at])).toEqual([
    ["remove", "item", "user", 102],
    ["patch", "item", "user", 102],
    ["add", "item", "user", 101],
    ["add", "item", "user", 101],
  ]);
  const { entries } = await readNotebook(db, repo);
  expect(renderNotebook(entries)).toBe("- tests use PGlite, never Docker");
});

test("a call with one failing operation writes nothing", async () => {
  await edit([{ action: "add", content: "alpha" }]);
  const result = await edit([
    { action: "add", content: "beta" },
    { action: "patch", old_text: "alpha", content: "  " },
  ]);
  expect(result).toMatchObject({ ok: false, operation: 1, revision: 1 });
  expect(await bodies()).toEqual(["alpha"]);
  expect(await notebookChanges(db, repo)).toHaveLength(1);
  expect(await edit([])).toMatchObject({ ok: false });
  expect(await edit([{ action: "add", content: "x".repeat(1_001) }])).toMatchObject({ ok: false });
});

test("old_text matching two entries or none fails with the current entries", async () => {
  await edit([
    { action: "add", content: "deploy on friday" },
    { action: "add", content: "never deploy on monday" },
  ]);
  const twice = await edit([{ action: "remove", old_text: "deploy on" }]);
  expect(twice).toMatchObject({ ok: false, reason: "operation 1: old_text matches 2 entries" });
  expect(twice.entries.map((e) => e.body)).toEqual(["deploy on friday", "never deploy on monday"]);
  const none = await edit([{ action: "patch", old_text: "tuesday", content: "x" }]);
  expect(none).toMatchObject({ ok: false, reason: "operation 1: old_text matches no entry" });
  expect(none.entries).toHaveLength(2);
});

test("the same text added twice is stored once", async () => {
  await edit([{ action: "add", content: "use  the\nfake  GitHub" }]);
  const again = await edit([{ action: "add", content: "use the fake GitHub " }]);
  expect(again).toMatchObject({
    ok: true,
    revision: 1,
    changes: [],
    applied: [{ duplicate: true }],
  });
  expect(await bodies()).toHaveLength(1);
});

test("the limit is checked on the whole call", async () => {
  const big = (letter: string) => letter.repeat(1_000);
  await edit(
    [..."abcd"].map((letter) => ({ action: "add" as const, content: big(letter) })),
    user,
  );
  const over = await edit([{ action: "add", content: big("e") }], user);
  expect(over).toMatchObject({ ok: false, size: 4_000, limit: NOTEBOOK_LIMITS.user });
  if (!over.ok) expect(over.reason).toContain("over its 4000 limit");
  expect(over.entries).toHaveLength(4);
  expect(await notebookChanges(db, user)).toHaveLength(4);
  const fits = await edit(
    [
      { action: "add", content: big("e") },
      { action: "remove", old_text: "aaaa" },
    ],
    user,
  );
  expect(fits).toMatchObject({ ok: true, size: 4_000 });
});

test("concurrent adds both land, unless together they exceed the limit", async () => {
  const both = await Promise.all([
    edit([{ action: "add", content: "left" }]),
    edit([{ action: "add", content: "right" }]),
  ]);
  expect(both.map((r) => r.ok)).toEqual([true, true]);
  expect((await bodies()).toSorted()).toEqual(["left", "right"]);
  expect((await readNotebook(db, repo)).revision).toBe(2);

  await edit(
    [..."abc"].map((l) => ({ action: "add" as const, content: l.repeat(1_000) })),
    user,
  );
  const racing = await Promise.all([
    edit([{ action: "add", content: "x".repeat(800) }], user),
    edit([{ action: "add", content: "y".repeat(800) }], user),
  ]);
  expect(racing.filter((r) => r.ok)).toHaveLength(1);
  expect(await bodies(user)).toHaveLength(4);
});

test("undo restores a patched entry and refuses when the entry changed again", async () => {
  await edit([{ action: "add", content: "first wording" }]);
  await edit([{ action: "patch", old_text: "first", content: "second wording" }]);
  const [patch] = await notebookChanges(db, repo);
  const undone = await undoNotebookChange(db, repo, patch!.id, actor());
  expect(undone).toMatchObject({ ok: true, revision: 3 });
  expect(await bodies()).toEqual(["first wording"]);

  await edit([{ action: "patch", old_text: "first", content: "third wording" }]);
  await edit([{ action: "patch", old_text: "third", content: "fourth wording" }]);
  const [, third] = await notebookChanges(db, repo);
  const refused = await undoNotebookChange(db, repo, third!.id, actor());
  expect(refused).toMatchObject({ ok: false, reason: "the entry has changed since" });
  expect(await bodies()).toEqual(["fourth wording"]);
});

test("undo deletes an add and brings a removed entry back unless it is there again", async () => {
  await edit([{ action: "add", content: "keep me" }]);
  const [add] = await notebookChanges(db, repo);
  await undoNotebookChange(db, repo, add!.id, actor());
  expect(await bodies()).toEqual([]);
  const [remove] = await notebookChanges(db, repo);
  expect(remove!.action).toBe("remove");
  await edit([{ action: "add", content: "keep me" }]);
  expect(await undoNotebookChange(db, repo, remove!.id, actor())).toMatchObject({
    ok: false,
    reason: "the same text is in the notebook again",
  });
  await edit([{ action: "remove", old_text: "keep" }]);
  expect(await undoNotebookChange(db, repo, remove!.id, actor())).toMatchObject({ ok: true });
  expect(await bodies()).toEqual(["keep me"]);
  expect(await undoNotebookChange(db, repo, "missing", actor())).toMatchObject({ ok: false });
});

test("stored text has secrets removed", async () => {
  const token = `ghp_${"a".repeat(30)}`;
  await edit([{ action: "add", content: `push with ${token}` }]);
  const [body] = await bodies();
  expect(body).toBe("push with [redacted]");
  expect(JSON.stringify(await notebookChanges(db, repo))).not.toContain(token);
});

const entry = "Closeout runs lint first. Tests use PGlite. Merges squash.";

test("edit replaces one passage and keeps the rest of the entry", async () => {
  await edit([{ action: "add", content: entry }]);
  const result = await edit([
    { action: "edit", old_text: "Tests use PGlite.", content: "Tests use PGlite or Postgres." },
  ]);
  expect(result).toMatchObject({ ok: true, applied: [{ action: "edit", duplicate: false }] });
  expect(await bodies()).toEqual([
    "Closeout runs lint first. Tests use PGlite or Postgres. Merges squash.",
  ]);
});

test("edit with empty content deletes the passage", async () => {
  await edit([{ action: "add", content: entry }]);
  expect(
    await edit([{ action: "edit", old_text: " Tests use PGlite.", content: "" }]),
  ).toMatchObject({ ok: true });
  expect(await bodies()).toEqual(["Closeout runs lint first. Merges squash."]);
});

test("edit without content is refused", async () => {
  await edit([{ action: "add", content: entry }]);
  expect(await edit([{ action: "edit", old_text: "Tests use PGlite." }])).toMatchObject({
    ok: false,
    reason: "operation 1: content is required; use an empty string to delete the passage",
  });
  expect(await bodies()).toEqual([entry]);
});

test("edit whose old_text occurs twice in the entry writes nothing", async () => {
  await edit([{ action: "add", content: entry }]);
  const result = await edit([
    { action: "add", content: "another note" },
    { action: "edit", old_text: "s ", content: "S " },
  ]);
  expect(result).toMatchObject({
    ok: false,
    operation: 1,
    reason: "operation 2: old_text occurs 3 times in the entry; give a longer passage",
  });
  expect(await bodies()).toEqual([entry]);
  expect(await notebookChanges(db, repo)).toHaveLength(1);
});

test("edit whose old_text is in two entries is refused", async () => {
  await edit([
    { action: "add", content: "deploy on friday" },
    { action: "add", content: "never deploy on monday" },
  ]);
  expect(await edit([{ action: "edit", old_text: "deploy", content: "ship" }])).toMatchObject({
    ok: false,
    reason: "operation 1: old_text matches 2 entries",
  });
});

test("edit that would empty the entry or change nothing is refused", async () => {
  await edit([{ action: "add", content: "short" }]);
  expect(await edit([{ action: "edit", old_text: "short", content: "  " }])).toMatchObject({
    ok: false,
    reason: "operation 1: the entry would be empty; use remove",
  });
  expect(await edit([{ action: "edit", old_text: "short", content: "short" }])).toMatchObject({
    ok: false,
    reason: "operation 1: the edit changes nothing",
  });
  expect(await bodies()).toEqual(["short"]);
});

test("edit whose result is over 1,000 characters is refused", async () => {
  await edit([{ action: "add", content: `${"a".repeat(900)} tail` }]);
  const result = await edit([{ action: "edit", old_text: "tail", content: "b".repeat(200) }]);
  expect(result).toMatchObject({ ok: false, operation: 0 });
  if (!result.ok) expect(result.reason).toContain("over the 1000 limit");
  expect(await bodies()).toEqual([`${"a".repeat(900)} tail`]);
});

test("edit stores dollar patterns in content literally", async () => {
  await edit([{ action: "add", content: entry }]);
  await edit([{ action: "edit", old_text: "PGlite", content: "$& and $1 and $$" }]);
  expect(await bodies()).toEqual([
    "Closeout runs lint first. Tests use $& and $1 and $$. Merges squash.",
  ]);
});

test("edit is stored as a whole-entry patch that undo restores", async () => {
  await edit([{ action: "add", content: entry }]);
  await edit([{ action: "edit", old_text: "Merges squash.", content: "Merges rebase." }]);
  const [change] = await notebookChanges(db, repo);
  expect(change).toMatchObject({
    action: "patch",
    before: entry,
    after: "Closeout runs lint first. Tests use PGlite. Merges rebase.",
  });
  expect(await undoNotebookChange(db, repo, change!.id, actor())).toMatchObject({ ok: true });
  expect(await bodies()).toEqual([entry]);
});

test("an add and an edit in one call apply together or not at all", async () => {
  await edit([{ action: "add", content: entry }], user);
  const together = await edit(
    [
      { action: "add", content: "a second note" },
      { action: "edit", old_text: "lint", content: "oxlint" },
    ],
    user,
  );
  expect(together).toMatchObject({ ok: true, revision: 2 });
  expect(await bodies(user)).toEqual([
    "Closeout runs oxlint first. Tests use PGlite. Merges squash.",
    "a second note",
  ]);
  await edit(
    [..."abc"].map((l) => ({ action: "add" as const, content: l.repeat(1_000) })),
    user,
  );
  const over = await edit(
    [
      { action: "add", content: "x".repeat(100) },
      { action: "edit", old_text: "oxlint", content: "y".repeat(900) },
    ],
    user,
  );
  expect(over).toMatchObject({ ok: false });
  if (!over.ok) expect(over.reason).toContain("over its 4000 limit");
  expect((await bodies(user)).slice(0, 2)).toEqual([
    "Closeout runs oxlint first. Tests use PGlite. Merges squash.",
    "a second note",
  ]);
  expect(await bodies(user)).toHaveLength(5);
});

test("edit may not target an entry added by the same call", async () => {
  expect(
    await edit([
      { action: "add", content: "fresh note" },
      { action: "edit", old_text: "fresh", content: "new" },
    ]),
  ).toMatchObject({
    ok: false,
    reason: "operation 2: old_text matches an entry added by this call",
  });
});

const briefEntry = (id: string, size: number, updatedAt: number) => ({
  id,
  body: id.padEnd(size, "."),
  updatedAt,
});
const marked = (counts: Record<string, [number, number]>) =>
  new Map(Object.entries(counts).map(([id, [useful, wrong]]) => [id, { useful, wrong }]));
const shownIds = (selection: { shown: { id: string }[] }) => selection.shown.map((e) => e.id);

test("a notebook within the budget is shown whole in stored order", () => {
  const entries = [briefEntry("c", 10, 3), briefEntry("a", 10, 1), briefEntry("b", 10, 2)];
  expect(notebookBriefEntries(entries, marked({ a: [0, 5] }), 30)).toEqual({
    shown: entries,
    omitted: 0,
    omittedChars: 0,
  });
});

test("over the budget the newest fill a third and the rest goes to the most useful", () => {
  const entries = [
    briefEntry("a", 10, 1),
    briefEntry("b", 10, 2),
    briefEntry("c", 10, 3),
    briefEntry("d", 10, 4),
  ];
  const selection = notebookBriefEntries(entries, marked({ a: [3, 0], b: [1, 0] }), 30);
  expect(selection).toEqual({
    shown: [entries[0]!, entries[1]!, entries[3]!],
    omitted: 1,
    omittedChars: 10,
  });
});

test("an entry marked wrong more than useful ranks below an unmarked one", () => {
  const entries = [
    briefEntry("a", 10, 3),
    briefEntry("b", 10, 1),
    briefEntry("c", 10, 2),
    briefEntry("d", 10, 4),
  ];
  expect(shownIds(notebookBriefEntries(entries, marked({ a: [1, 2] }), 30))).toEqual([
    "b",
    "c",
    "d",
  ]);
});

test("an entry too large for the space left is skipped for a smaller lower-ranked one", () => {
  const entries = [
    briefEntry("1", 15, 1),
    briefEntry("2", 10, 2),
    briefEntry("3", 5, 3),
    briefEntry("4", 10, 4),
  ];
  const selection = notebookBriefEntries(entries, marked({ "1": [5, 0], "2": [2, 0] }), 30);
  expect(shownIds(selection)).toEqual(["1", "3", "4"]);
  expect(selection).toMatchObject({ omitted: 1, omittedChars: 10 });
});

test("ties break on id and the shown entries keep the stored order", () => {
  const entries = [
    briefEntry("a", 10, 5),
    briefEntry("b", 10, 5),
    briefEntry("c", 10, 5),
    briefEntry("d", 10, 5),
  ];
  const first = notebookBriefEntries(entries, new Map(), 30);
  expect(shownIds(first)).toEqual(["b", "c", "d"]);
  expect(notebookBriefEntries(entries, new Map(), 30)).toEqual(first);
  const reversed = notebookBriefEntries(entries.toReversed(), new Map(), 30);
  expect(shownIds(reversed)).toEqual(["d", "c", "b"]);
});

test("repository and project notebooks accept up to 48,000 and 12,000 characters", async () => {
  for (const [scope, limit] of [
    [repo, 48_000],
    [project, 12_000],
  ] as const) {
    const contents = Array.from({ length: limit / 1_000 }, (_, index) =>
      `${scope.kind} ${index}`.padEnd(1_000, "x"),
    );
    for (let start = 0; start < contents.length; start += 8) {
      const batch = contents.slice(start, start + 8);
      const result = await edit(
        batch.map((content) => ({ action: "add" as const, content })),
        scope,
      );
      expect(result.ok).toBe(true);
    }
    expect(await readNotebook(db, scope)).toMatchObject({ size: limit, limit });
    const over = await edit([{ action: "add", content: "one more" }], scope);
    expect(over).toMatchObject({ ok: false, size: limit });
    if (!over.ok) expect(over.reason).toContain(`over its ${limit} limit`);
  }
});

const scopedEntry = (id: string, updatedAt: number, trigger: string) => ({
  ...briefEntry(id, 10, updatedAt),
  triggers: [trigger],
  scopeGlobs: [],
});

test("over the budget, matching scoped entries come first and unmatched ones are left out", () => {
  const general = ["a", "b", "c", "d"].map((id, index) => briefEntry(id, 10, index + 10));
  const entries = [scopedEntry("m", 1, "queue"), scopedEntry("n", 99, "vm"), ...general];
  const select = (text: string) =>
    notebookBriefEntries(
      entries,
      marked({ n: [9, 0] }),
      40,
      notebookScopeMatcher({ text, paths: [] }),
    );
  expect(shownIds(select("Fix the queue"))).toEqual(["m", "b", "c", "d"]);
  expect(select("Fix the queue")).toMatchObject({ omitted: 2, omittedChars: 20 });
  expect(shownIds(select("Fix the page"))).toEqual(["a", "b", "c", "d"]);
});

test("matching scoped entries reserve at most five places and half the budget, then the space left", () => {
  const scoped = Array.from({ length: 7 }, (_, index) => scopedEntry(`s${index}`, index, "queue"));
  const general = Array.from({ length: 9 }, (_, index) => briefEntry(`g${index}`, 10, index));
  const matches = notebookScopeMatcher({ text: "queue", paths: [] });
  const shown = (budget: number, list = [...scoped, ...general]) =>
    shownIds(notebookBriefEntries(list, new Map(), budget, matches));
  expect(shown(120).filter((id) => id.startsWith("s"))).toEqual(["s2", "s3", "s4", "s5", "s6"]);
  expect(shown(40).filter((id) => id.startsWith("s"))).toEqual(["s5", "s6"]);
  expect(shown(70, [...scoped, general[0]!])).toEqual(["s1", "s2", "s3", "s4", "s5", "s6", "g0"]);
});

test("triggers match whole words and globs match paths the issue names", () => {
  const issue = {
    text: "Rebase stalls the Merge-Queue.\nSee `src/merge/lane.ts`, ./src/db and docs. paths: test/a.ts",
    paths: ["*", "packages/plugin-x"],
  };
  const matches = notebookScopeMatcher(issue);
  const trigger = (value: string) => matches({ triggers: [value], scopeGlobs: [] });
  const glob = (value: string) => matches({ triggers: [], scopeGlobs: [value] });
  expect(["merge queue", "REBASE", "stalls the"].map(trigger)).toEqual([true, true, true]);
  expect(["merg", "queue merge", "rebases"].map(trigger)).toEqual([false, false, false]);
  expect(
    ["src/merge/**", "src/db/**", "test/*.ts", "packages/plugin-x/**", "**/lane.ts"].map(glob),
  ).toEqual([true, true, true, true, true]);
  expect(["docs/**", "src/loop/**", "stalls/**"].map(glob)).toEqual([false, false, false]);
});

test("triggers and globs are cleaned, bounded, kept by later edits and restored by undo", async () => {
  const scoped = { triggers: ["merge queue"], scopeGlobs: ["src/merge/**"] };
  await edit([
    {
      ...{ action: "add", content: "squash at the head" },
      ...{ triggers: [" merge  queue ", "merge queue"], scope_globs: ["src/merge/**"] },
    },
  ]);
  const stored = async () => (await readNotebook(db, repo)).entries[0];
  expect(await stored()).toMatchObject(scoped);
  await edit([{ action: "patch", old_text: "squash", content: "rebase, then squash" }]);
  expect(await stored()).toMatchObject({ body: "rebase, then squash", ...scoped });
  const cleared = await edit([{ action: "edit", old_text: "rebase", triggers: [] }]);
  expect(await stored()).toMatchObject({ body: "rebase, then squash", triggers: [] });
  await undoNotebookChange(db, repo, cleared.ok ? cleared.changes[0]!.id : "", actor());
  expect(await stored()).toMatchObject(scoped);
  const removed = await edit([{ action: "remove", old_text: "squash" }]);
  await undoNotebookChange(db, repo, removed.ok ? removed.changes[0]!.id : "", actor());
  expect(await stored()).toMatchObject({ body: "rebase, then squash", ...scoped });
  for (const [settings, reason] of [
    [{ triggers: Array.from({ length: 7 }, (_, i) => `word ${i}`) }, "triggers holds 7 values"],
    [{ triggers: ["x".repeat(61)] }, "a value in triggers is 61 characters"],
    [{ triggers: ["a!"] }, 'trigger "a!" needs at least 3'],
    [{ scope_globs: ["/etc/**"] }, "must be relative to the repository"],
    [{ scope_globs: ["**/*"] }, "would match every file"],
  ] as const) {
    const refused = await edit([{ action: "edit", old_text: "squash", ...settings }]);
    expect(refused.ok ? "" : refused.reason).toContain(reason);
  }
});

test("undoing an older change is refused once the entry's triggers changed", async () => {
  const added = await edit([{ action: "add", content: "alpha" }]);
  await edit([{ action: "edit", old_text: "alpha", triggers: ["queue"] }]);
  expect(
    await undoNotebookChange(db, repo, added.ok ? added.changes[0]!.id : "", actor()),
  ).toMatchObject({ ok: false, reason: "the entry has changed since" });
});

test("episodic entries have their own limit, and a promotion that overfills core writes nothing", async () => {
  const fill = (label: string) => label.padEnd(1_000, "x");
  for (const batch of [0, 1])
    await edit(
      Array.from({ length: batch ? 4 : 8 }, (_, index) => ({
        ...{ action: "add" as const, content: fill(`core ${batch}-${index} `) },
      })),
      project,
    );
  const added = await edit(
    [{ action: "add", content: "flaky since May", tier: "episodic" }],
    project,
  );
  expect(added).toMatchObject({ ok: true, size: 12_000, episodicSize: 15, episodicLimit: 120_000 });
  const promote: NotebookOperation = { action: "edit", old_text: "flaky", tier: "core" };
  const refused = await edit([promote], project);
  expect(refused).toMatchObject({ ok: false, size: 12_000, episodicSize: 15 });
  expect(refused.ok ? "" : refused.reason).toContain("would hold 12015 characters");
  const promoted = await edit([{ action: "remove", old_text: "core 0-0" }, promote], project);
  expect(promoted).toMatchObject({ ok: true, size: 11_015, episodicSize: 0 });
  const change = promoted.ok ? promoted.changes[1]! : null;
  expect(change).toMatchObject({
    ...{ action: "patch", before: "flaky since May", after: "flaky since May" },
    ...{ beforeMeta: { tier: "episodic" }, afterMeta: { tier: "core" } },
  });
  expect(await undoNotebookChange(db, project, change!.id, actor())).toMatchObject({
    ...{ ok: true, size: 11_000, episodicSize: 15 },
  });
  const over = await edit([{ action: "add", content: "mine", tier: "episodic" }], {
    ...project,
    kind: "user",
  });
  expect(over).toMatchObject({ ok: false, reason: expect.stringContaining("no episodic notes") });
});

test("a full episodic tier refuses another entry and names its own limit", async () => {
  for (let batch = 0; batch < 15; batch++)
    await edit(
      Array.from({ length: 8 }, (_, index) => ({
        ...{ action: "add" as const, tier: "episodic" as const },
        content: `${batch}-${index} `.padEnd(1_000, "x"),
      })),
      project,
    );
  const over = await edit([{ action: "add", content: "more", tier: "episodic" }], project);
  expect(over).toMatchObject({
    ok: false,
    reason:
      "the episodic notes would hold 120004 characters, over their 120000 limit; remove or shorten entries in the same call",
  });
  expect(await edit([{ action: "add", content: "more" }], project)).toMatchObject({ ok: true });
});

test("only episodic matches lose rank with age, by half every 30 days", () => {
  const day = 86_400_000;
  const match = (id: string, tier: "core" | "episodic", days: number, relevance = 1) => ({
    ...{ id, body: id, tier, relevance, updatedAt: (100 - days) * day },
  });
  const ranked = (...matches: ReturnType<typeof match>[]) =>
    rankNotebookMatches(matches, marked({ liked: [3, 0] }), 100 * day).map(({ id }) => id);
  expect(ranked(match("old", "episodic", 60), match("new", "episodic", 1))).toEqual(["new", "old"]);
  expect(ranked(match("new", "episodic", 1), match("core", "core", 99))).toEqual(["core", "new"]);
  expect(ranked(match("a", "episodic", 30, 1), match("b", "core", 99, 0.51))).toEqual(["b", "a"]);
  expect(ranked(match("a", "episodic", 30, 1), match("b", "core", 99, 0.49))).toEqual(["a", "b"]);
  expect(ranked(match("new", "episodic", 0), match("liked", "episodic", 29))).toEqual([
    "liked",
    "new",
  ]);
});
