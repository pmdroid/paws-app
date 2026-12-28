import { setWorkDependenciesSteps } from "../src/intake";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  completeMergedItemSteps,
  getWorkItemSteps,
  itemFiledIssuesSteps,
  listItemBlockerNodesSteps,
  listWorkGroupChildrenSteps,
  recordConfirmedRemoteMergeSteps,
  savePullRequestDraftSteps,
  workspaceSessionIds,
  workStartSteps,
  type Db,
} from "../src/db";
import { keepLeftForLaterSteps } from "../src/loop";
import {
  createFollowUpRoute,
  saveAndStartSplitChildrenSteps,
  saveFollowUpsSteps,
} from "../src/follow-ups";
import { dismissWork, saveAndStartWork, saveWork, type StartActor } from "../src/work-start";
import { issueWorkspaceSession } from "../src/workspace";
import type { SubIssueDraft } from "../src/core";
import type { StatusReview } from "../src/dashboard";
import { createFindingIssueRoute } from "../src/finding-issues";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

const ADA: StartActor = { workspaceId: "workspace", userId: "ada" };
const BO: StartActor = { workspaceId: "workspace", userId: "bo" };
const ORIGIN = "https://paws.example";

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  openStores.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values([
        { id: "ada", linearUserId: "linear-ada", name: "Ada", email: "ada@example.test" },
        { id: "bo", linearUserId: "linear-bo", name: "Bo", email: "bo@example.test" },
      ]),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values(
        ["ada", "bo"].map((userId) => ({
          workspaceId: "workspace",
          userId,
          role: userId === "ada" ? "admin" : "member",
          source: "linear",
          active: 1,
          checkedAt: 1,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
  );
  return db;
}

async function startedOrigin(db: Db) {
  const saved = await saveAndStartWork(db, {
    actor: ADA,
    title: "Plan the widget sort",
    brief: "Plan a colour sort for widgets.",
    repository: "acme/widgets",
    idempotencyKey: "origin",
    now: 1_000,
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  return saved.item;
}

const drafts: SubIssueDraft[] = [
  {
    title: "Add the sort key",
    description: "Store a colour key.",
    acceptanceCriteria: ["Keyed"],
    blockedBy: [],
  },
  {
    title: "Sort the list",
    description: "Sort by the key.",
    acceptanceCriteria: [],
    blockedBy: [0],
  },
];

const visibleTo = (db: Db, actor: StartActor) =>
  workspaceSessionIds(db, actor.workspaceId, actor.userId, "client");

const clearBlockers = (db: Db, key: string) =>
  db.transaction((q) =>
    setWorkDependenciesSteps(q, { ...ADA, repositories: ["acme/widgets"], key, dependsOn: [] }),
  );

test("split parts retain remote and native blockers and original keys after a partial filing", async () => {
  const db = await openStore();
  const origin = await startedOrigin(db);
  const input = {
    originItemId: origin.id,
    splitId: "partial",
    actor: ADA,
    repository: "acme/widgets",
    drafts: [...drafts, { ...drafts[1]!, title: "Finish the list", blockedBy: [0, 1] }],
    previousIssues: [null, "old-issue", null],
    now: 2_000,
  };
  const save = () => db.transaction((q) => saveAndStartSplitChildrenSteps(q, input));
  const saved = await save();
  if (!saved.ok) throw new Error(saved.refusal.message);
  expect(saved.items.map((item) => item.title)).toEqual(["Add the sort key", "Finish the list"]);
  const last = saved.items[1]!;
  expect((await db.run((q) => workStartSteps(q, last.id)))?.idempotencyKey).toBe("split:partial:3");
  expect(await save()).toMatchObject({ ok: true, created: false, items: saved.items });
  expect(await clearBlockers(db, last.identifier)).toEqual({
    ok: false,
    reason: "managed_relation",
  });
  const blockers = await db.run((q) => listItemBlockerNodesSteps(q, last));
  expect(blockers).toHaveLength(2);
  expect(blockers).toContainEqual({ kind: "item", ref: saved.items[0]!.id });
  expect(blockers).toContainEqual({ kind: "linear", ref: "old-issue" });
});

test("a split of native work saves its parts as started child work items in order", async () => {
  const db = await openStore();
  const origin = await startedOrigin(db);
  const input = {
    originItemId: origin.id,
    splitId: "q1",
    actor: ADA,
    repository: "acme/widgets",
    drafts,
    now: 2_000,
  };
  const saved = await db.transaction((q) => saveAndStartSplitChildrenSteps(q, input));
  if (!saved.ok) throw new Error(saved.refusal.message);
  expect(saved.created).toBe(true);
  expect(saved.items.map((item) => item.title)).toEqual(["Add the sort key", "Sort the list"]);
  expect(await clearBlockers(db, saved.items[1]!.identifier)).toEqual({
    ok: false,
    reason: "managed_relation",
  });
  const [first, second] = saved.items.map((item) => item.id);
  const children = await db.run((q) => listWorkGroupChildrenSteps(q, origin.id));
  expect(children.map((child) => child.id)).toEqual([first!, second!]);
  expect(children.every((child) => child.state === "queued")).toBe(true);
  const blockers = await db.run((q) => listItemBlockerNodesSteps(q, { id: second! }));
  expect(blockers).toEqual([expect.objectContaining({ kind: "item", ref: first })]);
  const filed = await db.run((q) => itemFiledIssuesSteps(q, origin.id));
  expect(filed.map((row) => [row.sourceKind, row.sourceRef, row.started])).toEqual([
    ["item", first!, true],
    ["item", second!, true],
  ]);
  const again = await db.transaction((q) => saveAndStartSplitChildrenSteps(q, input));
  if (!again.ok) throw new Error(again.refusal.message);
  expect(again.created).toBe(false);
  expect(again.items.map((item) => item.id)).toEqual([first!, second!]);
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(3);
});

test("follow-ups need work that Paws started", async () => {
  const db = await openStore();
  const saved = await db.transaction((q) =>
    saveFollowUpsSteps(q, { originItemId: "nope", kind: "finding", key: "k", drafts, now: 1 }),
  );
  expect(saved.ok).toBe(false);
});

test("a dismissed follow-up is cancelled and never started, and dismissing twice is a no-op", async () => {
  const db = await openStore();
  const saved = await saveWork(db, {
    actor: ADA,
    title: "Tidy",
    brief: "Tidy up.",
    repository: "acme/widgets",
    idempotencyKey: "tidy",
    now: 1_000,
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  const first = await dismissWork(db, { actor: ADA, itemId: saved.item.id, now: 2_000 });
  expect(first.ok).toBe(true);
  const second = await dismissWork(db, { actor: ADA, itemId: saved.item.id, now: 3_000 });
  expect(second.ok).toBe(true);
  const item = (await db.run((q) => getWorkItemSteps(q, saved.item.id)))!;
  expect(item.state).toBe("cancelled");
});

test("the dashboard starts or dismisses a follow-up of visible work", async () => {
  const db = await openStore();
  const origin = await startedOrigin(db);
  const saved = await db.transaction((q) =>
    saveFollowUpsSteps(q, {
      originItemId: origin.id,
      kind: "finding",
      key: "finding:q1",
      drafts,
      now: 2_000,
    }),
  );
  if (!saved.ok) throw new Error(saved.refusal.message);
  const { session } = await issueWorkspaceSession(db, {
    workspaceId: "workspace",
    userId: "bo",
    now: 3_000,
  });
  const handle = createFollowUpRoute({ db, now: () => 4_000 });
  const post = async (path: string, body: unknown, principal: StartActor = BO) =>
    handle(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          "x-paws-csrf": session.csrfToken,
        },
        body: JSON.stringify(body),
      }),
      { principal, session, origin: ORIGIN, sessionIds: await visibleTo(db, principal) },
    );
  const [first, second] = saved.items;
  const proposed = (await db.run((q) => workStartSteps(q, first!.id)))!;
  const hidden = await post(
    "/api/follow-ups/start",
    { itemId: first!.id, version: proposed.version },
    { workspaceId: "elsewhere", userId: "bo" },
  );
  expect(hidden?.status).toBe(404);
  const started = await post("/api/follow-ups/start", {
    itemId: first!.id,
    version: proposed.version,
  });
  expect(started?.status).toBe(200);
  expect(await started!.json()).toMatchObject({ started: true, state: "queued" });
  const dismissed = await post("/api/follow-ups/dismiss", { itemId: second!.id });
  expect(dismissed?.status).toBe(200);
  expect((await db.run((q) => getWorkItemSteps(q, second!.id)))!.state).toBe("cancelled");
  const late = await post("/api/follow-ups/dismiss", { itemId: first!.id });
  expect(late?.status).toBe(409);
  const unsigned = await handle(
    new Request(`${ORIGIN}/api/follow-ups/start`, { method: "POST" }),
    undefined,
  );
  expect(unsigned?.status).toBe(401);
});

test("a pre-existing finding on native work is kept as a follow-up in Paws, once", async () => {
  const db = await openStore();
  const origin = await startedOrigin(db);
  const finding = {
    severity: "P2",
    location: "src/widgets/sort.ts:7",
    explanation: "unchecked null: the sort reads a missing key",
    evidence: "sort.ts:7",
    preExisting: true,
    blocking: false,
    since: "new",
  } as const;
  const review: StatusReview = {
    id: "independent-review",
    rounds: [
      { attempt: 1, baseSha: "a1", headSha: "b2", failOn: "P1", findings: [finding], fixed: [] },
    ],
  };
  const { session } = await issueWorkspaceSession(db, {
    workspaceId: "workspace",
    userId: "bo",
    now: 3_000,
  });
  const handle = createFindingIssueRoute({
    db,
    reviews: async () => [review],
    now: () => 4_000,
  });
  const post = async () =>
    handle(
      new Request(`${ORIGIN}/api/review-findings/issues`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          "x-paws-csrf": session.csrfToken,
        },
        body: JSON.stringify({
          itemId: origin.key,
          reviewId: review.id,
          location: finding.location,
          explanation: finding.explanation,
        }),
      }),
      { principal: BO, session, origin: ORIGIN, sessionIds: await visibleTo(db, BO) },
    );
  const first = await post();
  expect(first?.status).toBe(200);
  const body = (await first!.json()) as { identifier: string; url: string; filed: boolean };
  expect(body.filed).toBe(true);
  expect(body.url).toBe(`${ORIGIN}/dashboard/issues/${body.identifier}`);
  const kept = await db.run((q) => q.all(q.orm.select().from(q.t.reviewFindingIssue)));
  expect(kept).toEqual([
    expect.objectContaining({ sourceKind: "item", identifier: body.identifier, itemId: origin.id }),
  ]);
  const followUp = (await db.run((q) => getWorkItemSteps(q, kept[0]!.sourceRef)))!;
  expect(followUp.state).toBe("proposed");
  const filed = await db.run((q) => itemFiledIssuesSteps(q, origin.id));
  expect(filed.map((row) => row.sourceRef)).toEqual([followUp.id]);
  const second = await post();
  expect(await second!.json()).toMatchObject({ identifier: body.identifier, filed: false });
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(2);
});

async function mergedNativeItem(db: Db, remaining: { title: string; scope: string }[]) {
  const saved = await saveAndStartWork(db, {
    actor: ADA,
    title: "Sort the widgets",
    brief: "Sort widgets by colour.",
    repository: "acme/widgets",
    idempotencyKey: "merging",
    now: 1_000,
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  const item = saved.item;
  await db.run((q) =>
    q.exec(
      q.orm.update(q.t.workItem).set({ state: "merge_queue" }).where(eq(q.t.workItem.id, item.id)),
    ),
  );
  await db.run((q) =>
    recordConfirmedRemoteMergeSteps(q, {
      itemId: item.id,
      repositoryOwner: "acme",
      repositoryName: "widgets",
      pullNumber: 7,
      pullUrl: null,
      mergeSha: "sha",
      confirmedAt: 2_000,
    }),
  );
  await db.run((q) =>
    savePullRequestDraftSteps(q, item.id, { title: "Sort", body: "Sorted.", remaining }, 2_000),
  );
  return item;
}

const leftForLater = [
  { title: "Sort the archive", scope: "src/archive.ts still lists widgets unsorted." },
  { title: "Document the sort", scope: "docs/widgets.md does not mention the colour order." },
];

test("a merged item with no issue keeps each part left for later as proposed follow-up work, once", async () => {
  const db = await openStore();
  const item = await mergedNativeItem(db, leftForLater);
  const keepLeftForLater = keepLeftForLaterSteps(() => 3_000);
  const merge = () =>
    db.transaction((q) =>
      completeMergedItemSteps(q, { itemId: item.id, now: 3_000, keepLeftForLater }),
    );

  expect(await merge()).toMatchObject({ state: "merged" });
  const followUps = async () => {
    const filed = await db.run((q) => itemFiledIssuesSteps(q, item.id));
    return Promise.all(
      filed.map(async (row) => ({
        row,
        work: (await db.run((q) => getWorkItemSteps(q, row.sourceRef)))!,
      })),
    );
  };
  const first = await followUps();
  expect(first.map(({ row }) => [row.sourceKind, row.title, row.started])).toEqual([
    ["item", "Sort the archive", false],
    ["item", "Document the sort", false],
  ]);
  expect(first.every(({ work }) => work.state === "proposed")).toBe(true);
  expect(first[0]!.work.linearIssueId).toBeNull();
  const start = await db.run((q) => workStartSteps(q, first[0]!.work.id));
  expect(start).toMatchObject({ repository: "acme/widgets", startedAt: null });
  // Why: No Linear issue to file them under, so the merge queues no remaining-issues message.
  const outbox = await db.run((q) => q.all(q.orm.select().from(q.t.outbox)));
  expect(outbox.filter((row) => row.op === "linear.remaining_issues")).toEqual([]);

  expect(await merge()).toBeNull();
  await db.run((q) =>
    q.exec(
      q.orm.update(q.t.workItem).set({ state: "merge_queue" }).where(eq(q.t.workItem.id, item.id)),
    ),
  );
  expect(await merge()).toMatchObject({ state: "merged" });
  const again = await followUps();
  expect(again.map(({ work }) => work.id)).toEqual(first.map(({ work }) => work.id));
  const items = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
  expect(items).toHaveLength(3);
});
