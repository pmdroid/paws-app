import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { SubIssueDraft } from "../src/core";
import {
  createMcpGrantSteps,
  filedIssueOriginsSteps,
  getWorkItemSteps,
  ITEM_DEPENDENCY,
  markPersonMergeSteps,
  mcpWorkOriginSteps,
  outsideOriginSteps,
  personMergeRequiredSteps,
  unfinishedMcpWorkCountSteps,
  workStartSteps,
  type Db,
} from "../src/db";
import {
  saveAndStartSplitChildrenSteps,
  saveFindingGroupSteps,
  saveFollowUpsSteps,
} from "../src/follow-ups";
import { riskApprovalFor } from "../src/loop";
import { createLiveWorkWriter } from "../src/outside-requests";
import { handleSessionMessage, SESSION_MESSAGE_PATH } from "../src/session-controls";
import {
  approveWork,
  createWorkSchedule,
  runWorkScheduleOccurrence,
  saveWork,
  startWork,
} from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { openedPull, ruleCollection, type Pull } from "./rule-collection-fixture";
import { MCP_ADDRESS } from "./signed-in-plugins";

const openStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of openStores.splice(0)) await close();
});

const ADA = { workspaceId: "workspace", userId: "ada" };
const REPOSITORY = "acme/widgets";
const DAY = 86_400_000;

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
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "ada", githubId: 1, name: "Ada", email: "ada@example.test" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        ...ADA,
        role: "admin",
        source: "invite",
        active: 1,
        checkedAt: 1,
      }),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: REPOSITORY,
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "workspace", repository: REPOSITORY, teamId: "team" }),
    (q) =>
      q.orm.insert(q.t.mcpClient).values({
        workspaceId: "workspace",
        clientId: "client",
        kind: "registered",
        name: "Probe",
        redirectUris: ["http://127.0.0.1/callback"],
        createdAt: 1,
      }),
  );
  await db.transaction((q) =>
    createMcpGrantSteps(q, {
      address: MCP_ADDRESS,
      ...ADA,
      id: "grant",
      clientId: "client",
      label: "Probe",
      scopes: ["paws:runtime:read", "paws:work:write"],
      repositories: null,
      expiresAt: 10 * DAY,
      now: 1,
    }),
  );
  return db;
}

async function proposedBy(db: Db, source: "MCP" | "a person") {
  const work = {
    title: "Sort the widgets",
    brief: "Sort widgets by colour.",
    repository: REPOSITORY,
    idempotencyKey: "first",
  };
  if (source === "a person") {
    const saved = await saveWork(db, { ...work, actor: ADA, now: 100 });
    if (!saved.ok) throw new Error(saved.refusal.message);
    return saved.item.id;
  }
  const writer = createLiveWorkWriter({
    store: db,
    origin: () => "https://paws.example.test",
    now: () => 100,
  });
  const added = await writer.addWork(
    {
      ...ADA,
      grantId: "grant",
      clientId: "client",
      repositories: [REPOSITORY],
      sessions: null,
      write: true,
      startRepositories: [],
    },
    work,
  );
  if ("refused" in added) throw new Error("refused");
  const [row] = await db.run((q) =>
    q.all(
      q.orm
        .select({ id: q.t.workItem.id })
        .from(q.t.workItem)
        .where(eq(q.t.workItem.pawsKey, added.id)),
    ),
  );
  return row!.id;
}

async function start(db: Db, itemId: string) {
  const version = async () => (await db.run((q) => workStartSteps(q, itemId)))!.version;
  const approved = await approveWork(db, {
    actor: ADA,
    itemId,
    version: await version(),
    now: 150,
  });
  if (!approved.ok) throw new Error(approved.refusal.message);
  const started = await startWork(db, {
    actor: ADA,
    itemId,
    expectedVersion: await version(),
    now: 200,
  });
  if (!started.ok) throw new Error(started.refusal.message);
}

const drafts: SubIssueDraft[] = [
  { title: "Add the sort key", description: "Store it.", acceptanceCriteria: [], blockedBy: [] },
];

async function split(db: Db, originItemId: string) {
  const input = { originItemId, splitId: "s", actor: ADA, repository: REPOSITORY, drafts };
  const saved = await db.transaction((q) =>
    saveAndStartSplitChildrenSteps(q, { ...input, now: 300 }),
  );
  if (!saved.ok) throw new Error(saved.refusal.message);
  return saved.items[0]!.id;
}

async function followUp(db: Db, originItemId: string) {
  const key = `finding:${originItemId}`;
  const saved = await db.transaction((q) =>
    saveFollowUpsSteps(q, { originItemId, kind: "finding", key, drafts, now: 400 }),
  );
  if (!saved.ok) throw new Error(saved.refusal.message);
  return saved.items[0]!.id;
}

async function continuation(db: Db, itemId: string) {
  await db.run((q) =>
    q.exec(
      q.orm.update(q.t.workItem).set({ state: "completed" }).where(eq(q.t.workItem.id, itemId)),
    ),
  );
  const response = await handleSessionMessage(
    new Request(`https://paws.example.test${SESSION_MESSAGE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ itemId, message: "Go on.", requestId: "r1", startFresh: true }),
    }),
    { store: db, principal: ADA, sessionIds: [], send: async () => "sent", now: () => 500 },
  );
  expect(response?.status).toBe(200);
  const links = await db.run((q) =>
    q.all(q.orm.select().from(q.t.itemFiledIssue).where(eq(q.t.itemFiledIssue.itemId, itemId))),
  );
  return links.at(-1)!.sourceRef;
}

async function findingGroup(db: Db, itemId: string) {
  const plain = await saveWork(db, {
    actor: ADA,
    title: "Other work",
    brief: "Other work.",
    repository: REPOSITORY,
    idempotencyKey: "other",
    now: 100,
  });
  if (!plain.ok) throw new Error(plain.refusal.message);
  type Input = Parameters<typeof saveFindingGroupSteps>[1];
  const finding = (id: number) => ({ id }) as unknown as Input["rows"][number];
  const from = (id: string) => [{ itemId: id, sessionKey: null }];
  const key = await db.transaction((q) =>
    saveFindingGroupSteps(q, {
      actor: ADA,
      group: { id: "g", repository: REPOSITORY } as Input["group"],
      rows: [finding(1), finding(2)],
      items: new Map([
        [1, from(plain.item.id)],
        [2, from(itemId)],
      ]) as Input["items"],
      sessions: null as unknown as Input["sessions"],
      now: 600,
    }),
  );
  const [row] = await db.run((q) =>
    q.all(q.orm.select().from(q.t.workItem).where(eq(q.t.workItem.pawsKey, key))),
  );
  return row!.id;
}

async function scheduled(db: Db, itemId: string) {
  const { version } = (await db.run((q) => workStartSteps(q, itemId)))!;
  const made = await createWorkSchedule(db, {
    actor: ADA,
    itemId,
    version,
    frequency: "daily",
    localTime: "09:30",
    timeZone: "Europe/Berlin",
    now: 200,
  });
  if (!made.ok) throw new Error(made.refusal.message);
  const { id, nextOccurrence } = made.schedule;
  const run = await runWorkScheduleOccurrence(db, { scheduleId: id, now: nextOccurrence! });
  if (run.status !== "created") throw new Error(run.status);
  return run.itemId;
}

const keptRule =
  (pull: Omit<Pull, "number">, cites = "S1"): Make =>
  async (db, itemId) => {
    await openedPull(db, itemId, REPOSITORY, 7);
    const actor = { ...ADA, repository: REPOSITORY };
    const rules = await ruleCollection(db, actor, [{ number: 7, ...pull }]);
    await rules.collect(cites);
    return rules.keep();
  };

type Make = (db: Db, first: string) => Promise<string>;
const started =
  (make: Make): Make =>
  async (db, first) => {
    await start(db, first);
    return make(db, first);
  };

const made: [string, Make][] = [
  ["a piece of a split", started(split)],
  ["a follow-up", started(followUp)],
  [
    "a follow-up of a follow-up of a piece",
    started(async (db, first) => followUp(db, await followUp(db, await split(db, first)))),
  ],
  ["a continuation", started(continuation)],
  ["a finding group with other work", started(findingGroup)],
  ["a scheduled run", scheduled],
  ["a rule from a pull request comment", started(keptRule({ comments: ["Keep it apart."] }))],
  ["a rule from a review thread", started(keptRule({ thread: "Keep it apart." }))],
  [
    "a rule from a document read beside a comment",
    started(keptRule({ comments: ["Keep it apart."] }, "S2")),
  ],
  [
    "a rule from a comment on a follow-up",
    started(async (db, first) => {
      return keptRule({ comments: ["Keep it apart."] })(db, await followUp(db, first));
    }),
  ],
];

const approval = (db: Db, itemId: string) =>
  riskApprovalFor(db, {
    itemId,
    head: "a".repeat(40),
    publicUrl: null,
    samePatch: async () => true,
  });

test.each(made)("%s of MCP-added work waits for a person's approval", async (_name, make) => {
  const db = await openStore();
  const first = await proposedBy(db, "MCP");
  const item = await make(db, first);
  expect(item).not.toBe(first);
  expect(await db.run((q) => mcpWorkOriginSteps(q, item))).toBeNull();
  expect(await db.run((q) => outsideOriginSteps(q, item))).toMatchObject({
    itemId: first,
    clientName: "Probe",
  });
  expect(await approval(db, item)).toBe("missing");
  const counted = await db.run((q) => unfinishedMcpWorkCountSteps(q, "workspace", "ada"));
  const { state } = (await db.run((q) => getWorkItemSteps(q, first)))!;
  expect(counted).toBe(state === "completed" ? 0 : 1);
});

test.each(made)("%s of connected-app work waits for a person to merge", async (_name, make) => {
  const db = await openStore();
  const first = await proposedBy(db, "a person");
  await db.transaction((q) => markPersonMergeSteps(q, first, "example", 150));
  const item = await make(db, first);
  const record = (await db.run((q) => getWorkItemSteps(q, item)))!;
  expect(await db.run((q) => personMergeRequiredSteps(q, record))).toBe(true);
});

test.each(made)("%s of a person's own work merges as before", async (_name, make) => {
  const db = await openStore();
  const item = await make(db, await proposedBy(db, "a person"));
  const record = (await db.run((q) => getWorkItemSteps(q, item)))!;
  expect(await db.run((q) => outsideOriginSteps(q, item))).toBeNull();
  expect(await db.run((q) => personMergeRequiredSteps(q, record))).toBe(false);
  expect(await approval(db, item)).toBe("not_required");
});

test("work whose schedule is gone, and work that is gone, can't be told apart from outside work", async () => {
  const db = await openStore();
  const item = await scheduled(db, await proposedBy(db, "a person"));
  expect(await db.run((q) => filedIssueOriginsSteps(q, ITEM_DEPENDENCY, item))).toEqual([]);
  await db.run((q) => q.exec(q.orm.delete(q.t.workSchedule)));
  expect(await db.run((q) => outsideOriginSteps(q, item))).toBe("unknown");
  expect(await approval(db, item)).toBe("missing");
  expect(await db.run((q) => outsideOriginSteps(q, "gone"))).toBe("unknown");
});
