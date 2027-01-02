import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createFakeTracker,
  createLinearIssueProvider,
  linearSourceDefinition,
  type PolledIssue,
} from "../packages/plugin-linear/src/linear";
import { FakeClock, holdLine, LINEAR_PROVIDER } from "../src/core";
import { workspaceDispatchPg } from "./fake-workspace";
import {
  issueProviderEventKey,
  issueProviderEventSteps,
  listItemBlockerNodesSteps,
  listItemHolds,
  recordConfirmedRemoteMerge,
  type Db,
} from "../src/db";
import { createFakeRunnerReleases } from "../packages/plugin-github/src/github";
import { blockingIssuesSteps, itemReadiness } from "../src/intake";
import {
  createFakeIssueProvider,
  fakeIssueProviderDefinition,
  type IssueDependency,
} from "../src/plugins";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { wireSources } from "./wire-sources";

const MERGE = "a".repeat(40);
let store: { db: Db; close(): Promise<void> };
let stop = async () => {};

beforeEach(async () => {
  store = await tempStore();
});

afterEach(async () => {
  await stop();
  await store.close();
});

async function seedMember() {
  const { db } = store;
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "One", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "member",
        linearUserId: "linear-member",
        name: "Member",
        email: "member@example.test",
      }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId: "member",
        role: "admin",
        source: "manual",
        active: 1,
        checkedAt: Date.now(),
        revokedAt: null,
      }),
  );
}

async function waiting(labels: readonly string[]) {
  const { db } = store;
  await seedMember();
  const provider = createFakeIssueProvider({ instance: "fake" });
  const releases = createFakeRunnerReleases();
  const deploys = new Set<string>();
  const { intake, blockerHolds } = await wireSources(db, {
    issueProviders: [{ instance: "fake", definition: fakeIssueProviderDefinition, provider }],
    releases: releases.lookup,
    deployed: async (sha) => deploys.has(sha),
  });
  stop = () => intake.stop();
  provider.users.set("actor", { id: "actor", name: "Member", email: "member@example.test" });
  const send = async (event: Parameters<typeof provider.record>[0]) => {
    provider.record(event);
    await intake.pollOnce("fake");
    await intake.drain();
  };
  const start = async (externalId: string) => {
    provider.addIssue({ externalId, key: externalId.toUpperCase(), title: externalId });
    await send({ externalId, event: "start_requested", actorId: "actor" });
    const rows = await db.run((q) =>
      q.all(
        q.orm
          .select({ id: q.t.workItem.id })
          .from(q.t.workItem)
          .where(eq(q.t.workItem.issueExternalId, externalId)),
      ),
    );
    if (rows.length !== 1) throw new Error(`Expected work for ${externalId}.`);
    return rows[0]!.id;
  };
  const blocker = await start("first");
  const blockedBy = (dependency: Exclude<IssueDependency, string> | null) =>
    provider.blockers.set("second", dependency ? [dependency] : []);
  blockedBy({ externalId: "first", labels });
  const item = await start("second");
  return {
    blockerHolds,
    blockedBy,
    start,
    blockers: provider.blockers,
    refresh: async (dependency: IssueDependency) => {
      provider.blockers.set("second", [dependency]);
      await send({ externalId: "second", event: "issue_changed" });
    },
    holdLine: async () => {
      await workspaceDispatchPg(db, { now: Date.now() });
      const held = (await listItemHolds(db)).find(({ itemId }) => itemId === item);
      return held ? holdLine(held) : null;
    },
    deploys,
    releases,
    hold: () => itemReadiness(db, item, "start"),
    reasons: () => db.run((q) => blockingIssuesSteps(q, item)),
    merge: async () => {
      await recordConfirmedRemoteMerge(db, {
        itemId: blocker,
        repositoryOwner: "acme",
        repositoryName: "web",
        pullNumber: 7,
        pullUrl: "https://github.com/acme/web/pull/7",
        mergeSha: MERGE,
        confirmedAt: Date.now(),
      });
      await seed(db, (q) =>
        q.orm.update(q.t.workItem).set({ state: "merged" }).where(eq(q.t.workItem.id, blocker)),
      );
    },
    closeBlocker: async (
      outcome: "completed" | "cancelled" | "withdrawn",
      now: readonly string[] = labels,
    ) => {
      blockedBy(
        outcome === "completed" ? { externalId: "first", labels: now, closed: true } : null,
      );
      await send({ externalId: "first", event: "issue_closed", outcome });
    },
  };
}

function runnerOn(runnerVersion: string) {
  const at = Date.now();
  return seed(
    store.db,
    (q) =>
      q.orm
        .insert(q.t.runner)
        .values({
          isolation: "issue_vm",
          ...{ id: "runner", workspaceId: "workspace", ownerUserId: "member", name: "r" },
          ...{ status: "active", createdAt: at, lastSeenAt: at },
        })
        .onConflictDoNothing(),
    (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId: "runner", runnerVersion, reportedAt: at })
        .onConflictDoUpdate({ target: q.t.runnerHostStatus.runnerId, set: { runnerVersion } }),
  );
}

test("a blocker labelled needs deploy holds its dependent until the running Paws has its merge", async () => {
  const f = await waiting(["Needs Deploy"]);
  expect(await f.hold()).toBe("blocked");
  expect(await f.reasons()).toEqual(["FIRST"]);

  await f.merge();
  await f.closeBlocker("completed");
  await f.blockerHolds.check();
  expect(await f.hold()).toBe("blocked");
  expect(await f.reasons()).toEqual(["waiting for the FIRST fix to be deployed"]);

  f.deploys.add(MERGE);
  await f.blockerHolds.check();
  expect(await f.hold()).toBeNull();
});

test("a blocker labelled needs runner release waits for a release and a runner that has it", async () => {
  const f = await waiting(["needs runner release"]);
  await f.merge();
  await f.closeBlocker("completed");
  await f.blockerHolds.check();
  expect(f.releases.calls).toEqual([{ repository: "acme/web", mergeSha: MERGE }]);
  expect(await f.reasons()).toEqual(["waiting for a runner release with FIRST"]);

  f.releases.releases.set(MERGE, "v9.9.9");
  await f.blockerHolds.check();
  expect(await f.hold()).toBe("blocked");
  await f.blockerHolds.check();
  expect(f.releases.calls).toHaveLength(2);

  await runnerOn("9.9.8");
  expect(await f.hold()).toBe("blocked");
  await runnerOn("9.9.9");
  expect(await f.hold()).toBeNull();
});

test("a label given to the blocker after its dependent was delegated still holds it", async () => {
  const f = await waiting([]);
  await f.merge();
  expect(await f.hold()).toBeNull();
  await f.closeBlocker("completed", ["needs deploy"]);
  expect(await f.hold()).toBe("blocked");
});

test("removing the label releases the dependent of a closed blocker", async () => {
  const f = await waiting(["needs deploy"]);
  await f.closeBlocker("completed");
  await f.blockerHolds.check();
  expect(await f.hold()).toBe("blocked");
  f.blockedBy({ externalId: "first", labels: [], closed: true });
  await f.blockerHolds.check();
  expect(await f.hold()).toBeNull();
});

test("a cancelled blocker holds nothing, whatever its label", async () => {
  const f = await waiting(["needs deploy"]);
  await f.closeBlocker("cancelled");
  expect(await f.hold()).toBeNull();
});

test("a blocker taken back from Paws is still open, so its dependent keeps waiting", async () => {
  const f = await waiting([]);
  expect(await f.hold()).toBe("blocked");
  await f.closeBlocker("withdrawn");
  expect(await f.hold()).toBe("blocked");
});

test("a closed blocker without such a label is no blocker", async () => {
  const f = await waiting(["bug"]);
  expect(await f.hold()).toBe("blocked");
  await f.closeBlocker("completed");
  expect(await f.hold()).toBeNull();
});

test("a blocker with no Paws item is named by the key its source gave", async () => {
  const f = await waiting([]);
  await f.refresh("id-7");
  expect(await f.holdLine()).toBe("blocked by id-7");
  await f.refresh({ externalId: "id-7", key: "ENG-7\nitem ENG-8 held" });
  expect(await f.holdLine()).toBe("blocked by id-7");
  await f.refresh({ externalId: "id-7", key: "ENG-7" });
  expect(await f.holdLine()).toBe("blocked by ENG-7");
  await f.refresh({ externalId: "id-7", key: "acme/app#12" });
  expect(await f.holdLine()).toBe("blocked by acme/app#12");
  await f.refresh({ externalId: "id-7", key: "OPS-3" });
  expect(await f.holdLine()).toBe("blocked by OPS-3");
  await f.refresh({ externalId: "id-7" });
  expect(await f.holdLine()).toBe("blocked by OPS-3");

  await f.start("id-7");
  expect(await f.holdLine()).toBe("blocked by ID-7");
});

test("a blocker's key is stored when its dependent starts", async () => {
  const f = await waiting([]);
  f.blockers.set("third", [{ externalId: "id-7", key: "ENG-7", labels: ["needs deploy"] }]);
  const third = await f.start("third");
  expect(await store.db.run((q) => listItemBlockerNodesSteps(q, { id: third }))).toEqual([
    { kind: "fake-issues", ref: "id-7", key: "ENG-7", hold: "deploy", holdMet: null },
  ]);
});

async function linearWaiting(count = 1) {
  const { db } = store;
  await seedMember();
  const clock = new FakeClock(Date.now());
  const now = () => clock.now();
  const epics = Array.from({ length: count }, (_, i) => ({
    linearIssueId: "work-" + i,
    identifier: "PAS-" + (i + 1),
    title: "Widget " + i,
    description: "Build it",
    acceptanceCriteria: null,
    subIssues: [],
  }));
  const tracker = createFakeTracker(epics);
  const reads: string[] = [];
  const unavailable = new Set<string>();
  const issues: PolledIssue[] = [];
  const sessions = epics.map(({ linearIssueId: issueId }) => ({
    id: "session-" + issueId,
    issueId,
    creatorId: "linear-member",
    createdAtMs: now(),
    updatedAtMs: now(),
  }));
  for (const { linearIssueId } of epics)
    tracker.deps.set(linearIssueId, [
      { blockedLinearIssueId: linearIssueId, blockerLinearIssueId: "first" },
    ]);
  const provider = createLinearIssueProvider({
    now,
    tracker: {
      loadEpic: tracker.loadEpic,
      setStatus: tracker.setStatus,
      async listDeps(id) {
        reads.push(id);
        if (unavailable.has(id)) throw new Error("Linear offline");
        return tracker.listDeps(id);
      },
    },
    webhookSecret: async () => null,
    users: async (id) => ({ id, name: "Member", email: "member@example.test" }),
    connection: async () => ({ connected: true }),
    pollSource: {
      poll: async () => ({
        sessions,
        issues,
        comments: [],
        activities: [],
        queried: true,
        caughtUp: true,
        budget: null,
      }),
    },
  });
  const { intake, blockerHolds } = await wireSources(db, {
    issueProviders: [{ instance: LINEAR_PROVIDER, definition: linearSourceDefinition, provider }],
    now,
  });
  stop = () => intake.stop();
  const poll = async () => {
    await intake.pollOnce(LINEAR_PROVIDER);
    await intake.drain();
  };
  await poll();
  const rows = await db.run((q) =>
    q.all(
      q.orm
        .select({ id: q.t.workItem.id, external: q.t.workItem.issueExternalId })
        .from(q.t.workItem)
        .orderBy(q.t.workItem.id),
    ),
  );
  expect(rows).toHaveLength(count);
  sessions.length = 0;
  reads.length = 0;
  const check = async () => {
    clock.advance(120_000);
    await blockerHolds.check();
  };
  return {
    db,
    clock,
    now,
    tracker,
    issues,
    unavailable,
    reads,
    rows,
    poll,
    check,
    dispatch: () => workspaceDispatchPg(db, { now: now() }),
  };
}

test("Linear releases work after all five close deliveries failed and the poll repeats the same event", async () => {
  const { db, clock, now, tracker, issues, unavailable, reads, rows, poll, check, dispatch } =
    await linearWaiting();
  expect(await dispatch()).toEqual([]);
  unavailable.add("work-0");
  clock.advance(1);
  const closedAtMs = now();
  issues.push({
    id: "first",
    identifier: "PAS-0",
    updatedAtMs: closedAtMs,
    labeled: false,
    delegated: false,
    closed: { stateType: "completed", closedAtMs },
  });
  await poll();
  for (const delay of [30_000, 60_000, 120_000, 240_000]) {
    clock.advance(delay);
    await poll();
  }
  const key = issueProviderEventKey(LINEAR_PROVIDER, "issue:first:closed:" + closedAtMs);
  expect(await db.run((q) => issueProviderEventSteps(q, key))).toMatchObject({
    attempts: 5,
    outcome: "failed",
  });
  unavailable.clear();
  tracker.deps.set("work-0", [
    {
      blockedLinearIssueId: "work-0",
      blockerLinearIssueId: "first",
      blockerStateType: "completed",
    },
  ]);
  await poll();
  expect(reads).toHaveLength(5);
  expect(await dispatch()).toEqual([]);
  await check();
  expect(await dispatch()).toEqual([rows[0]!.id]);
});

for (const state of ["canceled", "duplicate", "removed", "needs deploy", "needs runner release"]) {
  test("Linear blocker refresh observes " + state, async () => {
    const { tracker, check, dispatch, rows, reads } = await linearWaiting();
    const held = state.startsWith("needs");
    tracker.deps.set(
      "work-0",
      state === "removed"
        ? []
        : [
            {
              blockedLinearIssueId: "work-0",
              blockerLinearIssueId: "first",
              blockerStateType: held ? "completed" : state,
              blockerLabels: held ? [state] : [],
            },
          ],
    );
    await check();
    expect(reads).toContain("work-0");
    expect(await dispatch()).toEqual(held ? [] : [rows[0]!.id]);
  });
}

test("Linear rotates 30 waits in two rounds, keeps unread blockers and notices a new blocker", async () => {
  const { tracker, rows, unavailable, check, reads, db } = await linearWaiting(30);
  const first = rows[0]!.external!;
  const second = rows[1]!.external!;
  unavailable.add(first);
  tracker.deps.delete(first);
  tracker.deps.set(second, [{ blockedLinearIssueId: second, blockerLinearIssueId: "new" }]);
  const blockers = async (index: number) =>
    (await db.run((q) => listItemBlockerNodesSteps(q, { id: rows[index]!.id }))).map((b) => b.ref);
  await check();
  expect(reads).toHaveLength(25);
  expect(await blockers(0)).toEqual(["first"]);
  expect(await blockers(1)).toEqual(["new"]);
  unavailable.clear();
  await check();
  expect(new Set(reads).size).toBe(30);
  expect(await blockers(0)).toEqual([]);
});
