import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  addWorkflowRunSteps,
  failedCheckCountsSteps,
  findWorkByWordsSteps,
  reviewFindingCountsSteps,
  workflowRunHeadsSteps,
  type Db,
  type Q,
} from "../src/db";
import { seedWork } from "./plugin-rows-fixture";
import { openStore } from "./workflow-files-world";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await openStore());
  await seedWork(db);
  await db.transaction(function* (q) {
    for (const [id, title, teamName] of [
      ["one", "Checkout total shows nothing", "Web"],
      ["two", "Rename the checkout button", "Shop"],
      ["web", "Checkout total is rounded", null],
      ["else", "Checkout total of another company", "Web"],
    ] as const)
      yield* q.exec(
        q.orm.update(q.t.workItem).set({ title, teamName }).where(eq(q.t.workItem.id, id)),
      );
    let ordinal = 0;
    for (const [itemId, steps] of Object.entries({
      one: [
        ["types", "command", "failed", 10],
        ["lint", "command", "passed", 10],
        ["review", "review", "failed", 10],
        ["late", "command", "failed", 20],
        ["runs", "command", "failed", null],
      ],
      two: [
        ["types", "command", "failed", 19],
        ["build", "command", "exhausted", 19],
        ["e2e", "command", "failed", 9],
      ],
      web: [["types", "command", "failed", 12]],
      else: [["types", "command", "failed", 12]],
    } as const)) {
      yield* q.exec(
        q.orm.insert(q.t.closeoutProgress).values({
          ...{ id: itemId, itemId, taskId: itemId, base: "b", head: "h" },
          ...{ policyDigest: "p", startedAt: 1, updatedAt: 1 },
        }),
      );
      for (const [stepId, kind, state, finishedAt] of steps)
        yield* q.exec(
          q.orm.insert(q.t.closeoutStep).values({
            ...{ progressId: itemId, stepId, kind, state, finishedAt },
            ...{ command: "x", attempt: 1, ordinal: ordinal++ },
          }),
        );
    }
    for (const [id, repository, bugClass, items] of [
      [1, "Acme/App", "missing test", { one: 10, two: 19 }],
      [2, "acme/app", "race", { one: 20 }],
      [3, "acme/web", "missing test", { web: 10 }],
      [4, "acme/app", "missing test", { else: 10 }],
    ] as const) {
      const first = Object.keys(items)[0]!;
      yield* q.exec(
        q.orm.insert(q.t.reviewFinding).values({
          ...{ id, dedupeKey: `${id}`, repository, bugClass, path: "a.ts", lines: "1" },
          ...{ severity: "P1", review: "r", text: "t", why: "meets failOn" },
          ...{ firstItemId: first, firstHead: "h", firstSeenAt: 1 },
          ...{ lastItemId: first, lastHead: "h", lastSeenAt: 1 },
        }),
      );
      yield* q.exec(
        q.orm.insert(q.t.reviewFindingItem).values(
          Object.entries(items).map(([itemId, seenAt]) => ({
            ...{ findingId: id, itemId, headSha: "h", seenAt },
          })),
        ),
      );
    }
  });
});
afterAll(() => close());

const period = { from: 10, to: 20 };
const app = { workspaceId: "w", repositories: ["ACME/app"] };

test("failed checks of the period, by team, only of this workspace and these repositories", async () => {
  const count = (of: object = {}) =>
    db.run((q) => failedCheckCountsSteps(q, { ...app, ...period, ...of }));
  const names = (one: { group: string | null; title: string }) => `${one.group} ${one.title}`;
  expect((await count()).toSorted((a, b) => (names(a) < names(b) ? -1 : 1))).toEqual([
    { title: "build", group: "Shop", count: 1 },
    { title: "types", group: "Shop", count: 1 },
    { title: "types", group: "Web", count: 1 },
  ]);
  expect(await count({ repositories: ["acme/web"] })).toEqual([
    { title: "types", group: null, count: 1 },
  ]);
  expect(await count({ workspaceId: "other" })).toEqual([
    { title: "types", group: "Web", count: 1 },
  ]);
  expect(await count({ repositories: [] })).toEqual([]);
});

test("review findings of the period, by team, only of this workspace and these repositories", async () => {
  const count = (of: object = {}) =>
    db.run((q) => reviewFindingCountsSteps(q, { ...app, ...period, ...of }));
  expect((await count()).toSorted((a, b) => (a.group! < b.group! ? -1 : 1))).toEqual([
    { title: "missing test", group: "Shop", count: 1 },
    { title: "missing test", group: "Web", count: 1 },
  ]);
  expect(await count({ from: 20, to: 21 })).toEqual([{ title: "race", group: "Web", count: 1 }]);
  expect(await count({ workspaceId: "other" })).toHaveLength(1);
  expect(await count({ repositories: [] })).toEqual([]);
});

test("work is found by two rare words, and never in another workspace or repository", async () => {
  const find = async (words: string[], of: object = {}) =>
    (await db.run((q) => findWorkByWordsSteps(q, { ...app, words, ...of }))).map(({ id }) => id);
  expect(await find(["checkout", "total", "nothing"])).toEqual(["one"]);
  expect(await find(["checkout"])).toHaveLength(2);
  expect(await find(["checkout", "missing"])).toEqual([]);
  expect(
    await find(["checkout", "total"], { repositories: ["acme/app", "acme/web"] }),
  ).toHaveLength(2);
  /* Security: A word from a ticket is only a word. */
  expect(await find(["%", "_"])).toEqual([]);
  expect(await find(["' or 1=1 --", "checkout"])).toEqual([]);
  expect([await find([]), await find(["checkout"], { repositories: [] })]).toEqual([[], []]);
});

test("people see the runs of their teams, the newest first, page by page", async () => {
  const add = (q: Q, at: number, team: string | null, workspaceId = "w") =>
    addWorkflowRunSteps(
      q,
      {
        ...{ workspaceId, workflow: `${team}/a`, team, subject: `s${at}`, version: 1 },
        ...{ trigger: "a/b", definition: {}, commit: null, input: {}, content: "", itemId: null },
        why: null,
      },
      {},
      at,
    );
  await db.transaction(function* (q) {
    for (let at = 1; at <= 7; at++) yield* add(q, at, at % 2 ? "support" : "quality");
    yield* add(q, 8, null);
    yield* add(q, 9, "support", "other");
  });
  const list = (of: object) =>
    db.run((q) => workflowRunHeadsSteps(q, { workspaceId: "w", teams: null, limit: 3, ...of }));
  const subjects = async (of: object) => (await list(of)).map(({ subject }) => subject);
  const page = await list({ teams: ["support"] });
  expect(page.map(({ subject }) => subject)).toEqual(["s7", "s5", "s3"]);
  expect(await subjects({ teams: ["support"], after: page.at(-1)! })).toEqual(["s1"]);
  expect(await subjects({})).toEqual(["s8", "s7", "s6"]);
  expect(await subjects({ workflow: "quality/a" })).toEqual(["s6", "s4", "s2"]);
  expect(await subjects({ teams: [] })).toEqual([]);
  expect(await subjects({ teams: ["support"], workspaceId: "other" })).toEqual(["s9"]);
});
