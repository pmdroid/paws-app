import { boundAccountSteps } from "./bound-runner-account";
import { bindFixtureAccounts, offerFixtureModels } from "./pglite-fixtures";
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq, inArray, type SQL } from "drizzle-orm";
import {
  recordAccountObservation,
  bindAgentAccount,
  createAgentAccount,
  recordRunnerHostStatus,
  bindWorkItemRepository,
  insertRun,
  recordRunnerRepositories,
  syncSteps,
  setIssueVmRunnerSteps,
  standaloneTeamId,
  type Db,
  type Q,
} from "../src/db";
import {
  createRunnerPlacement,
  createRunnerPlacementBrowser,
  itemRunnerVerdictsSteps,
  SESSION_GRACE_MS,
  type PlacementRefusal,
  type PlacementRequest,
} from "../src/runner-placement";
import { recordIssueVmSteps } from "../src/issue-vm";
import { MINIMUM_RUNNER_VERSION } from "../src/runner-protocol";
import { RunnerCapacityWait, placementWaitMs } from "../src/core";
import { createRunnerWork } from "../src/runner-work";
import { workspaceId } from "../src/workspace";
import { handleWorkRequest, saveWork, startWork, WORK_API_PATH } from "../src/work-start";
import { probeRunnerPlacement } from "./local/runner-placement";
import { tempStore } from "./pglite";
import { saveSchedulingContext } from "./scheduling-context";
import { seed } from "./pglite-fixtures";

type Runner = {
  id: string;
  workspaceId: string;
  ownerUserId: string;
  createdAt: number;
  lastSeenAt: number;
  agent?: "codex" | "claude";
  isolation?: "none" | "issue_vm";
  capacity?: number;
};

async function insertRunner(db: Db, { agent = "codex", capacity, ...runner }: Runner) {
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.runner)
        .values({ name: runner.id, status: "active", isolation: "issue_vm" as const, ...runner }),
    (q) => q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId: runner.id, agent }),
    ...(capacity === undefined
      ? []
      : [(q: Q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: runner.id, capacity })]),
  );
  await bindFixtureAccounts(db, runner.id, agent);
  await offerFixtureModels(db, runner.id, agent, ["implementation-model", "review-model"]);
}

type Work = {
  runId: string;
  runnerId: string;
  workspaceId: string;
  commandId: string;
  leaseUntil: number;
  generation?: number;
  endedAt?: number | null;
};

function insertRunnerWork(db: Db, work: Work) {
  return seed(db, (q) =>
    q.orm.insert(q.t.runnerWork).values({ generation: 1, runnerFence: 0, ...work }),
  );
}

function updateRunnerWork(
  db: Db,
  values: { teardownConfirmedAt?: number; endedAt?: number | null; leaseUntil?: number },
  where?: (q: Q) => SQL | undefined,
) {
  return seed(db, (q) => q.orm.update(q.t.runnerWork).set(values).where(where?.(q)));
}

type RunnerValues = { status?: string; lastSeenAt?: number; revokedAt?: number };

function setRunner(db: Db, id: string | undefined, values: RunnerValues) {
  return seed(db, (q) =>
    q.orm
      .update(q.t.runner)
      .set(values)
      .where(id === undefined ? undefined : eq(q.t.runner.id, id)),
  );
}

type AgentPolicy = {
  quotaState?: string;
  cooldownUntil?: number;
  virtualFinish?: number;
  resolvedModel?: string;
};

async function setAgentPolicy(
  db: Db,
  runnerIds: string[] | string | undefined,
  values: AgentPolicy,
) {
  const ids = typeof runnerIds === "string" ? [runnerIds] : runnerIds;
  await seed(db, (q) =>
    q.orm
      .update(q.t.runnerAgentPolicy)
      .set(values)
      .where(ids === undefined ? undefined : inArray(q.t.runnerAgentPolicy.runnerId, ids)),
  );
  if (values.cooldownUntil || values.quotaState === "low") {
    const bindings = await db.run((q) => q.all(q.orm.select().from(q.t.agentAccountBinding)));
    for (const b of bindings.filter((entry) => ids === undefined || ids.includes(entry.runnerId)))
      await recordAccountObservation(db, {
        bindingId: b.id,
        ...(values.cooldownUntil
          ? { state: "exhausted" as const, resetsAt: values.cooldownUntil }
          : { state: "low" as const }),
        source: "result",
        sourceId: workspaceId(),
        observedAt: Date.now(),
        now: Date.now(),
      });
  }
}

function setIsolation(db: Db, runnerId: string, isolation: "none" | "issue_vm") {
  return seed(db, (q) =>
    q.orm.update(q.t.runner).set({ isolation }).where(eq(q.t.runner.id, runnerId)),
  );
}

function setCurrentRun(db: Db, itemId: string, runId: string) {
  return seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ currentRunId: runId }).where(eq(q.t.workItem.id, itemId)),
  );
}

function endRun(db: Db, runId: string) {
  return seed(db, (q) =>
    q.orm.update(q.t.run).set({ status: "ended" }).where(eq(q.t.run.id, runId)),
  );
}

type Usage = {
  commandId: string;
  runnerId: string;
  ownerUserId: string;
  role: string;
  startedAt: number;
  endedAt: number;
  itemId?: string;
  runId?: string;
  resolvedModel?: string;
};

function insertUsage(db: Db, usage: Usage) {
  return seed(db, (q) =>
    q.orm
      .insert(q.t.runnerExecutionUsage)
      .values({ agent: "codex", purpose: "work", outcome: "success", ...usage }),
  );
}

async function networkRequests(run: () => Promise<unknown>) {
  const real = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests++;
    throw new Error("Placement must not reach the network");
  }) as unknown as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = real;
  }
  return requests;
}

/* Why: Work a member started in Paws, under a fixed id the tests can name. */
async function insertStartedItem(
  db: Db,
  input: { id: string; workspaceId: string; ownerUserId: string; now: number },
) {
  const { id, now } = input;
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workItem).values({
        id,
        delegationId: `epic-${id}`,
        title: "Work item",
        branchName: `paws/${id}`,
        state: "queued",
        position: 0,
        createdAt: now,
        ownerUserId: input.ownerUserId,
      }),
    (q) =>
      q.orm.insert(q.t.workStart).values({
        itemId: id,
        workspaceId: input.workspaceId,
        idempotencyKey: `start:${id}`,
        mode: "code",
        proposedBy: input.ownerUserId,
        proposedAt: now,
        startedBy: input.ownerUserId,
        startedAt: now,
      }),
  );
}

async function placeItem() {
  const store = await tempStore();
  const { db } = store;
  const now = Date.now();
  let clock = now;
  const workspace = workspaceId();
  const people = { owner: workspaceId(), colleague: workspaceId(), pool: workspaceId() };
  const { owner, colleague, pool } = people;
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: workspace, linearOrganizationId: null, name: "Test", createdAt: now }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values(
        Object.entries(people).map(([name, id], index) => ({
          id,
          linearUserId: null,
          githubId: index + 1,
          name,
          email: `${name}@example.invalid`,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values(
        Object.values(people).map((userId) => ({
          workspaceId: workspace,
          userId,
          role: userId === owner ? ("admin" as const) : ("member" as const),
          source: "invite" as const,
          active: 1,
          checkedAt: now,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.workspaceUserTeam).values(
        Object.values(people).map((userId) => ({
          workspaceId: workspace,
          userId,
          teamId: standaloneTeamId(workspace),
        })),
      ),
  );
  await insertStartedItem(db, { id: "item", workspaceId: workspace, ownerUserId: owner, now });
  for (const [id, userId] of [
    ["own", owner],
    ["second", owner],
    ["lead", colleague],
    ["pool", pool],
    ["pool-two", pool],
  ] as const)
    await insertRunner(db, {
      id,
      workspaceId: workspace,
      ownerUserId: userId,
      isolation: userId === owner ? "issue_vm" : "none",
      createdAt: now,
      lastSeenAt: now,
    });
  const placement = createRunnerPlacement({
    store: db,
    now: () => clock,
  });
  return {
    db,
    close: store.close,
    placement,
    workspaceId: workspace,
    owner,
    colleague,
    pool,
    now: () => clock,
    async tick(ms: number) {
      clock += ms;
      await setRunner(db, undefined, { lastSeenAt: clock });
    },
    async ids(request: Partial<PlacementRequest> = {}) {
      return (
        await placement.candidates({
          itemId: "item",
          profile: { agent: "codex", model: "implementation-model" },
          role: "implementer" as const,
          purpose: "work" as const,
          ...request,
        })
      ).map((row) => row.id);
    },
  };
}

test("assignment errors identify the admission check that failed", async () => {
  const { db, placement, ids, tick, now, close } = await placeItem();
  try {
    const input = {
      itemId: "item",
      runnerId: "own",
      commandId: "test-command",
      startedAt: now(),
      profile: { agent: "codex", model: "implementation-model" },
      purpose: "work",
      role: "implementer",
    } as const;
    const account = await db.run((q) => boundAccountSteps(q, "own"));
    const start = (overrides = {}) =>
      db.transaction((q) => placement.startedSteps(q, { ...input, account, ...overrides }));
    const race = (reason: string) =>
      `Runner selection authority changed before assignment (${reason})`;
    await expect(start()).rejects.toThrow(race("admission missing"));
    await ids();
    await expect(start({ account: { ...account, accountId: "changed" } })).rejects.toThrow(
      race("account"),
    );
    await expect(start({ profile: { ...input.profile, model: "review-model" } })).rejects.toThrow(
      race("request"),
    );
    await tick(15_001);
    await expect(start()).rejects.toThrow(race("expired"));
    await ids();
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ version: 1 }).where(eq(q.t.workItem.id, "item")),
    );
    await expect(start()).rejects.toThrow(race("scope"));
    await ids();
    await setAgentPolicy(db, "own", { resolvedModel: "changed" });
    await expect(start()).rejects.toThrow(race("policy"));
  } finally {
    await close();
  }
});

test("Runner placement uses actual ownership, isolation, provider evidence and independent review", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-placement-"));
  try {
    const observations: boolean[] = [];
    await probeRunnerPlacement(root, (_name, passed) => observations.push(passed));
    expect(observations).toHaveLength(14);
    expect(observations.every(Boolean)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an item never runs on its owner's idle personal runner", async () => {
  const placed = await placeItem();
  try {
    await setIsolation(placed.db, "own", "none");
    const rejected: string[] = [];
    expect(
      await placed.ids({
        onRejected: ({ runnerId, detail }) => rejected.push(`${runnerId}: ${detail}`),
      }),
    ).toEqual(["second"]);
    expect(rejected).toContain("own: personal");
  } finally {
    await placed.close();
  }
});

test("a solo item runs on issue VM runners and not another member's runner", async () => {
  const placed = await placeItem();
  try {
    expect(await placed.ids()).toEqual(["own", "second"]);
  } finally {
    await placed.close();
  }
});

test("a preflight never goes to a paused runner", async () => {
  const placed = await placeItem();
  try {
    await setRunner(placed.db, "own", { status: "paused" });
    for (const role of ["implementer", "reviewer"] as const)
      expect(await placed.ids({ role, purpose: "prepare" })).toEqual(["second"]);
  } finally {
    await placed.close();
  }
});

test("work goes only to runners whose reported repositories include the item's repository", async () => {
  const placed = await placeItem();
  try {
    await bindWorkItemRepository(placed.db, "item", {
      owner: "Acme",
      repo: "Looky",
      remoteUrl: "https://github.com/Acme/Looky.git",
    });
    await seed(placed.db, (q) =>
      q.orm.insert(q.t.workspaceRepository).values({
        workspaceId: placed.workspaceId,
        repository: "acme/looky",
        teamId: standaloneTeamId(placed.workspaceId),
      }),
    );
    const now = placed.now();
    await recordRunnerRepositories(placed.db, "own", ["acme/paws-app"], now);
    const rejected: [string, string][] = [];
    expect(
      await placed.ids({ onRejected: ({ runnerId, detail }) => rejected.push([runnerId, detail]) }),
    ).toEqual(["second"]);
    expect(rejected).toContainEqual(["own", "repository not allowed in the runner's host config"]);
    await recordRunnerRepositories(placed.db, "own", ["ACME/looky"], now);
    await recordRunnerRepositories(placed.db, "second", null, now);
    expect(await placed.ids()).toEqual(["own", "second"]);
  } finally {
    await placed.close();
  }
});

test("an item never runs on its owner's runner that hosts issue VMs, and does once it stops", async () => {
  const placed = await placeItem();
  try {
    const host = {
      vmVcpus: 4,
      vmMemoryGb: 8,
      vmDiskGb: 40,
      reserveVcpus: 2,
      reserveMemoryGb: 4,
      slotCap: null,
    };
    await seed(placed.db, (q) =>
      q.orm
        .insert(q.t.vmHost)
        .values({ runnerId: "own", ...host, updatedAt: 0, updatedBy: placed.owner }),
    );
    const rejected: string[] = [];
    expect(
      await placed.ids({
        onRejected: ({ runnerId, detail }) => rejected.push(`${runnerId}: ${detail}`),
      }),
    ).toEqual(["second"]);
    expect(rejected).toContain("own: hosts issue VMs only");
    const verdicts = await placed.db.run((q) =>
      itemRunnerVerdictsSteps(q, placed.db, { itemId: "item", agent: "codex", now: placed.now() }),
    );
    // Why: Work that a listed runner refuses waits for it. Work that only a VM host sees gets a VM on it.
    expect(verdicts?.runners.map(({ id }) => id)).toEqual(["second"]);
    await seed(placed.db, (q) => q.orm.delete(q.t.vmHost).where(eq(q.t.vmHost.runnerId, "own")));
    expect(await placed.ids()).toEqual(["own", "second"]);
  } finally {
    await placed.close();
  }
});

test("work skips a runner that reports a pending upgrade, and returns once it stops", async () => {
  const placed = await placeItem();
  try {
    const version = MINIMUM_RUNNER_VERSION.join(".");
    const report = (upgradingTo?: string) =>
      recordRunnerHostStatus(
        placed.db,
        "own",
        { runnerVersion: version, ...(upgradingTo ? { upgradingTo } : {}) },
        placed.now(),
      );
    await report("99.0.0");
    const rejected: string[] = [];
    expect(
      await placed.ids({
        onRejected: ({ runnerId, code, detail }) =>
          rejected.push(`${runnerId}: ${code}: ${detail}`),
      }),
    ).toEqual(["second"]);
    expect(rejected).toContain("own: upgrading: upgrading to 99.0.0");
    await report();
    expect(await placed.ids()).toEqual(["own", "second"]);
  } finally {
    await placed.close();
  }
});

test("a small issue VM can use healthy shared memory while every work disk keeps its reserve", async () => {
  const placed = await placeItem();
  try {
    const totalBytes = 2_049_953_792;
    const report = async (mount: string, freeBytes: number, freeInodes = 1000) => {
      await recordRunnerHostStatus(
        placed.db,
        "own",
        {
          runnerVersion: MINIMUM_RUNNER_VERSION.join("."),
          filesystems: [{ mount, totalBytes, freeBytes, totalInodes: 1000, freeInodes }],
        },
        placed.now(),
      );
      return placed.ids();
    };
    expect(await report("/dev/shm", totalBytes)).toEqual(["own", "second"]);
    expect(await report("/dev/shm", Math.floor(totalBytes * 0.04))).toEqual(["second"]);
    expect(await report("/dev/shm", totalBytes, 49)).toEqual(["second"]);
    expect(await report("/work", totalBytes)).toEqual(["second"]);
    expect(await report("/dev/shm/work", totalBytes)).toEqual(["second"]);
  } finally {
    await placed.close();
  }
});

test("work skips a runner whose /tmp is almost full and names the mount", async () => {
  const placed = await placeItem();
  try {
    const gib = 1024 ** 3;
    const disk = (mount: string, totalBytes: number, freeBytes: number) => ({
      mount,
      totalBytes,
      freeBytes,
      totalInodes: 1_000_000,
      freeInodes: 900_000,
    });
    const report = (tmpFree?: number) =>
      recordRunnerHostStatus(
        placed.db,
        "own",
        {
          runnerVersion: MINIMUM_RUNNER_VERSION.join("."),
          ...(tmpFree === undefined
            ? {}
            : { filesystems: [disk("/", 157 * gib, 91 * gib), disk("/tmp", 8 * gib, tmpFree)] }),
        },
        placed.now(),
      );
    await report(512 * 1024 ** 2);
    const rejected: string[] = [];
    expect(
      await placed.ids({
        onRejected: ({ runnerId, detail }) => rejected.push(`${runnerId}: ${detail}`),
      }),
    ).toEqual(["second"]);
    expect(rejected).toContain("own: /tmp almost full (512 MB free)");
    await report(6 * gib);
    expect(await placed.ids()).toEqual(["own", "second"]);
    await report();
    expect(await placed.ids()).toEqual(["own", "second"]);
  } finally {
    await placed.close();
  }
});

test("an item never runs on its project lead's runner without isolation", async () => {
  const placed = await placeItem();
  try {
    await saveSchedulingContext(placed.db, {
      itemId: "item",
      projectId: "project",
      projectLeadId: placed.colleague,
    });
    const rejected: string[] = [];
    expect(
      await placed.ids({
        onRejected: ({ runnerId, detail }) => rejected.push(`${runnerId}: ${detail}`),
      }),
    ).toEqual(["own", "second"]);
    expect(rejected).toContain("lead: not-yours");
  } finally {
    await placed.close();
  }
});

test("an item may run on another member's issue VM runner", async () => {
  const placed = await placeItem();
  try {
    await setIsolation(placed.db, "pool", "issue_vm");
    expect(await placed.ids()).toEqual(["own", "pool", "second"]);
    await setRunner(placed.db, "own", { status: "paused" });
    await setRunner(placed.db, "second", { status: "paused" });
    expect(await placed.ids()).toEqual(["pool"]);
    await setIsolation(placed.db, "pool", "none");
    expect(await placed.ids()).toEqual([]);
  } finally {
    await placed.close();
  }
});

test("an issue VM's runner takes only its own item, and an item with a VM runs only on it", async () => {
  const placed = await placeItem();
  try {
    const { db } = placed;
    await setIsolation(db, "pool", "issue_vm");
    await setIsolation(db, "pool-two", "issue_vm");
    await insertStartedItem(db, {
      id: "other",
      workspaceId: placed.workspaceId,
      ownerUserId: placed.pool,
      now: Date.now(),
    });
    const vm = (itemId: string, memberUserId: string, runnerId: string) =>
      db.run(function* (q) {
        const id = yield* recordIssueVmSteps(q, {
          workspaceId: placed.workspaceId,
          itemId,
          memberUserId,
          provider: "boat",
          now: Date.now(),
        });
        yield* setIssueVmRunnerSteps(q, { id, runnerId });
      });
    await vm("other", placed.pool, "pool");
    const rejected: string[] = [];
    const onRejected = ({ runnerId, code, detail }: PlacementRefusal) =>
      rejected.push(`${runnerId}: ${detail}`, `${runnerId}: ${code}`);
    expect(await placed.ids({ onRejected })).toEqual(["own", "pool-two", "second"]);
    expect(rejected).toContain("pool: the issue VM of another item");
    expect(rejected).toContain("pool: offline");
    expect(await placed.ids({ previousRunnerId: "own" })).toEqual(["own", "pool-two", "second"]);
    await vm("item", placed.owner, "pool-two");
    expect(await placed.ids({ onRejected })).toEqual(["pool-two"]);
    expect(rejected).toContain("own: the item runs only in its own issue VM");
    rejected.length = 0;
    expect(await placed.ids({ previousRunnerId: "own", onRejected })).toEqual(["pool-two"]);
    expect(rejected.some((line) => line.endsWith("run pinned to another online runner"))).toBe(
      false,
    );
    await seed(db, (q) =>
      q.orm
        .update(q.t.issueVm)
        .set({ state: "failed", deletedAt: Date.now() })
        .where(eq(q.t.issueVm.itemId, "item")),
    );
    expect(await placed.ids()).toEqual(["own", "pool-two", "second"]);
  } finally {
    await placed.close();
  }
});

for (const otherOwner of ["owner", "pool"] as const)
  test(`a failed issue VM that still runs refuses an item of ${otherOwner === "owner" ? "the same" : "another"} owner until it is deleted`, async () => {
    const placed = await placeItem();
    try {
      const { db } = placed;
      await setIsolation(db, "pool", "issue_vm");
      await setIsolation(db, "pool-two", "issue_vm");
      const otherOwnerId = placed[otherOwner];
      await insertStartedItem(db, {
        id: "other",
        workspaceId: placed.workspaceId,
        ownerUserId: otherOwnerId,
        now: Date.now(),
      });
      const vm = (itemId: string, memberUserId: string, runnerId: string) =>
        db.run(function* (q) {
          const id = yield* recordIssueVmSteps(q, {
            workspaceId: placed.workspaceId,
            itemId,
            memberUserId,
            provider: "boat",
            now: Date.now(),
          });
          yield* setIssueVmRunnerSteps(q, { id, runnerId });
          return id;
        });
      const setVm = (id: string, values: { state: "awake" | "failed"; deletedAt?: number }) =>
        seed(db, (q) => q.orm.update(q.t.issueVm).set(values).where(eq(q.t.issueVm.id, id)));
      const otherVm = await vm("other", otherOwnerId, "pool");
      await setVm(otherVm, { state: "awake" });
      await setVm(otherVm, { state: "failed" });
      const rejected: string[] = [];
      const onRejected = ({ runnerId, detail }: PlacementRefusal) =>
        rejected.push(`${runnerId}: ${detail}`);
      expect(await placed.ids({ onRejected })).toEqual(["own", "pool-two", "second"]);
      expect(rejected).toContain("pool: the issue VM of another item");

      const ownVm = await vm("item", placed.owner, "pool-two");
      await setVm(ownVm, { state: "awake" });
      rejected.length = 0;
      expect(await placed.ids({ onRejected })).toEqual(["pool-two"]);
      expect(rejected).toContain("pool: the item runs only in its own issue VM");

      await setVm(ownVm, { state: "failed", deletedAt: Date.now() });
      await setVm(otherVm, { state: "failed", deletedAt: Date.now() });
      expect(await placed.ids()).toEqual(["own", "pool", "pool-two", "second"]);
    } finally {
      await placed.close();
    }
  });

test("a continuing task lands on the runner of its last session, or elsewhere after the grace period", async () => {
  const placed = await placeItem();
  try {
    const session = { session: { runnerId: "second" } };
    expect(await placed.ids()).toEqual(["own", "second"]);
    expect(await placed.ids(session)).toEqual(["second", "own"]);

    const run = await insertRun(placed.db, {
      itemId: "item",
      now: Date.now(),
      status: "active",
    });
    await insertRunnerWork(placed.db, {
      runId: run.id,
      runnerId: "second",
      workspaceId: placed.workspaceId,
      commandId: "busy",
      leaseUntil: Date.now() + 60 * 60_000,
    });
    expect(await placed.ids(session)).toEqual(["second"]);
    for (let waited = 0; waited < SESSION_GRACE_MS; waited += 30_000) {
      expect(await placed.ids(session)).toEqual(["second"]);
      await placed.tick(30_000);
    }
    expect(await placed.ids(session)).toEqual(["own", "second"]);

    await updateRunnerWork(placed.db, { teardownConfirmedAt: 1, endedAt: Date.now() }, (q) =>
      eq(q.t.runnerWork.runId, run.id),
    );
    expect(await placed.ids(session)).toEqual(["own", "second"]);
    await endRun(placed.db, run.id);
    expect(await placed.ids(session)).toEqual(["second", "own"]);
  } finally {
    await placed.close();
  }
});

test("a continuing task that checks back only after the grace period is offered other runners", async () => {
  const placed = await placeItem();
  try {
    const session = { session: { runnerId: "second" } };
    const run = await insertRun(placed.db, {
      itemId: "item",
      now: Date.now(),
      status: "active",
    });
    await insertRunnerWork(placed.db, {
      runId: run.id,
      runnerId: "second",
      workspaceId: placed.workspaceId,
      commandId: "busy",
      leaseUntil: Date.now() + 60 * 60_000,
    });
    expect(await placed.ids(session)).toEqual(["second"]);
    await placed.tick(SESSION_GRACE_MS + placementWaitMs(3));
    expect(await placed.ids(session)).toEqual(["own", "second"]);
  } finally {
    await placed.close();
  }
});

test("a continuing task does not wait for an offline session runner", async () => {
  const placed = await placeItem();
  try {
    await setRunner(placed.db, "second", { lastSeenAt: 0 });
    expect(await placed.ids({ session: { runnerId: "second" } })).toEqual(["own"]);
  } finally {
    await placed.close();
  }
});

test("a solo task lands only on its owner's runner without a network request", async () => {
  const placed = await placeItem();
  try {
    expect(
      await networkRequests(async () => expect(await placed.ids()).toEqual(["own", "second"])),
    ).toBe(0);
  } finally {
    await placed.close();
  }
});

test("a task waiting ten minutes for its busy session runner never uses the network", async () => {
  const placed = await placeItem();
  try {
    const session = { session: { runnerId: "second" } };
    const run = await insertRun(placed.db, {
      itemId: "item",
      now: Date.now(),
      status: "active",
    });
    await insertRunnerWork(placed.db, {
      runId: run.id,
      runnerId: "second",
      workspaceId: placed.workspaceId,
      commandId: "busy",
      leaseUntil: Date.now() + 60 * 60_000,
    });
    const offers: string[][] = [];
    const requests = await networkRequests(async () => {
      for (let attempt = 0; attempt < 13; attempt++) {
        offers.push(await placed.ids(session));
        await placed.tick(placementWaitMs(attempt));
      }
    });
    expect(offers.slice(0, 5)).toEqual(Array(5).fill(["second"]));
    expect(offers.slice(5)).toEqual(Array(8).fill(["own", "second"]));
    expect(requests).toBe(0);
  } finally {
    await placed.close();
  }
});

test("a task waiting for a runner retries after 5 s, 15 s, 30 s, then every minute", () => {
  expect(Array.from({ length: 6 }, (_, attempt) => placementWaitMs(attempt))).toEqual([
    5_000, 15_000, 30_000, 60_000, 60_000, 60_000,
  ]);
});

async function ownerPool(capacities: Record<string, number> = { a: 2, b: 2, c: 2 }) {
  const placed = await placeItem();
  const { db } = placed;
  await setRunner(db, undefined, { status: "revoked", revokedAt: placed.now() });
  for (const [id, capacity] of Object.entries(capacities))
    await insertRunner(db, {
      id,
      workspaceId: placed.workspaceId,
      ownerUserId: placed.owner,
      createdAt: placed.now(),
      lastSeenAt: placed.now(),
      capacity,
    });
  let commands = 0;
  return {
    ...placed,
    async occupy(runnerId: string) {
      const run = await insertRun(db, {
        itemId: "item",
        now: placed.now(),
        status: "active",
      });
      await insertRunnerWork(db, {
        runId: run.id,
        runnerId,
        workspaceId: placed.workspaceId,
        commandId: `work-${++commands}`,
        leaseUntil: placed.now() + 60 * 60_000,
      });
    },
    cpu(runnerId: string, cpuPercent: number | undefined, ageMs = 0) {
      return recordRunnerHostStatus(
        db,
        runnerId,
        { cpuPercent, runnerVersion: MINIMUM_RUNNER_VERSION.join(".") },
        placed.now() - ageMs,
      );
    },
    worked(runnerId: string, startedAt: number, endedAt: number) {
      return insertUsage(db, {
        commandId: `usage-${++commands}`,
        runnerId,
        ownerUserId: placed.owner,
        role: "implementer",
        startedAt,
        endedAt,
      });
    },
  };
}

async function withPool(
  run: (pool: Awaited<ReturnType<typeof ownerPool>>) => Promise<void>,
  capacities?: Record<string, number>,
) {
  const pool = await ownerPool(capacities);
  try {
    await run(pool);
  } finally {
    await pool.close();
  }
}

test("slots the caller reserved but has not assigned count as current load", () =>
  withPool(async (pool) => {
    expect(await pool.ids({ reserved: new Map([["a", 1]]) })).toEqual(["b", "c", "a"]);
  }));

test("a runner low on quota follows runners with quota left", () =>
  withPool(async (pool) => {
    const at = pool.now();
    await pool.worked("b", at - 30 * 60_000, at);
    await setAgentPolicy(pool.db, "a", { quotaState: "low" });
    expect(await pool.ids()).toEqual(["b", "c", "a"]);
  }));

test("a runner with quota left goes before one running on extra usage, which names it", () =>
  withPool(
    async (pool) => {
      await setAgentPolicy(pool.db, "a", { quotaState: "spent_extra" });
      await pool.worked("b", pool.now() - 30 * 60_000, pool.now());
      expect(await pool.ids()).toEqual(["b", "a"]);
      await pool.occupy("b");
      expect(await pool.ids()).toEqual(["b", "a"]);
      const profile = { agent: "codex" as const, model: "implementation-model" };
      await pool.db.transaction(function* (q) {
        return yield* pool.placement.startedSteps(q, {
          account: yield* boundAccountSteps(q, "a"),
          commandId: "command-a",
          runnerId: "a",
          itemId: "item",
          profile,
          role: "implementer",
          purpose: "work",
          startedAt: pool.now(),
        });
      });
      const response = await createRunnerPlacementBrowser({ store: pool.db })(
        new Request("http://127.0.0.1/api/runners/usage"),
        {
          workspaceId: pool.workspaceId,
          userId: pool.owner,
          role: "admin",
          authenticatedAt: pool.now(),
          teamIds: [],
        },
      );
      const body = (await response!.json()) as {
        usage: Array<{ commandId: string; preferredBecause: string | null }>;
      };
      expect(body.usage.find((row) => row.commandId === "command-a")!.preferredBecause).toBe(
        "runs on extra usage: no runner with quota was free",
      );
    },
    { a: 1, b: 1 },
  ));

test("a runner the item's owner can't use is never offered, even with quota left", async () => {
  const placed = await placeItem();
  try {
    await setAgentPolicy(placed.db, ["own", "second"], { quotaState: "spent_extra" });
    expect(await placed.ids()).toEqual(["own", "second"]);
  } finally {
    await placed.close();
  }
});

test("per-runner extra usage is an unknown route", async () => {
  const placed = await placeItem();
  try {
    const runnerId = workspaceId();
    await insertRunner(placed.db, {
      id: runnerId,
      workspaceId: placed.workspaceId,
      ownerUserId: placed.colleague,
      createdAt: 0,
      lastSeenAt: 0,
      agent: "claude",
    });
    const browser = createRunnerPlacementBrowser({ store: placed.db });
    const owner = {
      workspaceId: placed.workspaceId,
      userId: placed.colleague,
      role: "admin" as const,
      authenticatedAt: placed.now(),
      teamIds: [standaloneTeamId(placed.workspaceId)],
    };
    expect(
      await browser(
        new Request(`http://127.0.0.1/api/runners/${runnerId}/agents/claude/extra-usage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ extraUsage: true }),
        }),
        owner,
      ),
    ).toBeNull();
  } finally {
    await placed.close();
  }
});

test("the previous runner leads when free, trails after a failure and must still be eligible", async () => {
  const placed = await placeItem();
  try {
    const previousRunnerId = "second";
    for (const role of ["implementer", "reviewer", "implementer"] as const) {
      expect(await placed.ids({ previousRunnerId, role })).toEqual(["second", "own"]);
      await placed.tick(3 * SESSION_GRACE_MS);
    }
    // Invariant: A busy runner gets a short grace period unless it just failed.
    const reserved = new Map([["second", 1]]);
    expect(await placed.ids({ previousRunnerId, reserved })).toEqual(["second"]);
    expect(await placed.ids({ previousRunnerId, excludeRunnerIds: ["second"] })).toEqual([
      "own",
      "second",
    ]);
    expect(await placed.ids({ excludeRunnerIds: ["second"] })).toEqual(["own"]);
    await setAgentPolicy(placed.db, "second", { cooldownUntil: placed.now() + 60_000 });
    expect(await placed.ids({ previousRunnerId })).toEqual(["own"]);
    expect(await placed.ids({ previousRunnerId: "own", excludeRunnerIds: ["own"] })).toEqual([
      "own",
    ]);
  } finally {
    await placed.close();
  }
});

for (const revoked of [false, true]) {
  test(`reviewer preparation ignores historical model evidence after ${revoked ? "revocation" : "a moved review and ejection"}`, async () => {
    const placed = await placeItem();
    try {
      const at = placed.now();
      const run = await insertRun(placed.db, {
        itemId: "item",
        now: at,
        status: "active",
      });
      await insertRunnerWork(placed.db, {
        runId: run.id,
        runnerId: "second",
        workspaceId: placed.workspaceId,
        generation: 2,
        commandId: "review",
        leaseUntil: at,
        endedAt: at,
      });
      for (const [commandId, runnerId, role, resolvedModel] of [
        ["implement", "own", "implementer", "implementation-model"],
        ["review", "second", "reviewer", "review-model"],
      ] as const)
        await insertUsage(placed.db, {
          commandId,
          runnerId,
          ownerUserId: placed.owner,
          itemId: "item",
          runId: run.id,
          role,
          startedAt: at - 100,
          endedAt: at,
          resolvedModel,
        });
      if (revoked) await setRunner(placed.db, "second", { revokedAt: at, status: "revoked" });
      await setAgentPolicy(placed.db, undefined, { resolvedModel: "implementation-model" });
      const request = {
        role: "reviewer" as const,
        profile: { agent: "codex" as const },
        previousRunnerId: "second",
      };
      expect(await placed.ids({ ...request, purpose: "work" })).toEqual([]);
      expect(await placed.ids({ ...request, purpose: "prepare" })).toContain("own");
      /* Invariant: Even an explicitly matching profile must be probed so preflight can explain
       * the policy failure.
       */
      expect(
        await placed.ids({
          ...request,
          purpose: "prepare",
          profile: { agent: "codex", model: "implementation-model" },
        }),
      ).toContain("own");
    } finally {
      await placed.close();
    }
  });
}

test("placement reports every rejected runner and capacity waits include their reasons", async () => {
  const placed = await placeItem();
  try {
    await setRunner(placed.db, "second", { revokedAt: placed.now() });
    await setAgentPolicy(placed.db, "own", { cooldownUntil: placed.now() + 60_000 });
    const rejected: string[] = [];
    expect(
      await placed.ids({
        role: "reviewer",
        purpose: "prepare",
        onRejected: ({ runnerId, detail }) => rejected.push(`${runnerId}: ${detail}`),
      }),
    ).toEqual([]);
    expect(rejected.toSorted()).toEqual([
      "lead: not-yours",
      "own: agent account quota cooldown",
      "pool-two: not-yours",
      "pool: not-yours",
      "second: revoked",
    ]);
    const error = new RunnerCapacityWait([], undefined, rejected);
    expect(error.message).toContain("own: agent account quota cooldown");
    expect(error.message).toContain("second: revoked");
  } finally {
    await placed.close();
  }
});

async function movingRun() {
  const placed = await placeItem();
  await insertRunner(placed.db, {
    id: "gone",
    workspaceId: placed.workspaceId,
    ownerUserId: placed.owner,
    createdAt: 0,
    lastSeenAt: 0,
  });
  const run = await insertRun(placed.db, {
    itemId: "item",
    now: placed.now(),
    status: "active",
  });
  await setCurrentRun(placed.db, "item", run.id);
  const asked: string[] = [];
  const restore = (eligible: Record<string, "same" | "other">) => (_q: Q, runnerId: string) =>
    syncSteps((): { sameVersion: boolean } | null => {
      asked.push(runnerId);
      return eligible[runnerId] ? { sameVersion: eligible[runnerId] === "same" } : null;
    });
  return { ...placed, run, asked, restore, previousRunnerId: "gone" };
}

test("a moved run goes to the idle runner that can continue its agent session", async () => {
  const placed = await movingRun();
  try {
    const { previousRunnerId } = placed;
    expect(await placed.ids({ previousRunnerId })).toEqual(["own", "second"]);
    const restore = placed.restore({ second: "same" });
    expect(await placed.ids({ previousRunnerId, restore })).toEqual(["second", "own"]);
    expect(placed.asked.toSorted()).toEqual(["own", "second"]);
    const { accountId } = await placed.db.run((q) => boundAccountSteps(q, "second"));
    expect(
      await placed.ids({ previousRunnerId, session: { runnerId: previousRunnerId, accountId } }),
    ).toEqual(["second", "own"]);
    expect(
      await placed.ids({
        previousRunnerId,
        restore: placed.restore({ own: "other", second: "same" }),
      }),
    ).toEqual(["second", "own"]);
    expect(
      await placed.ids({
        previousRunnerId,
        restore: placed.restore({ own: "same", second: "same" }),
      }),
    ).toEqual(["own", "second"]);

    const profile = { agent: "codex" as const, model: "implementation-model" };
    await placed.placement.candidates({
      itemId: "item",
      profile,
      role: "implementer",
      purpose: "work",
      previousRunnerId,
      restore,
    });
    for (const runnerId of ["second", "own"])
      await placed.db.transaction(function* (q) {
        return yield* placed.placement.startedSteps(q, {
          account: yield* boundAccountSteps(q, runnerId),
          commandId: `command-${runnerId}`,
          runnerId,
          itemId: "item",
          runId: placed.run.id,
          profile,
          role: "implementer",
          purpose: "work",
          startedAt: placed.now(),
        });
      });
    const response = await createRunnerPlacementBrowser({ store: placed.db })(
      new Request("http://127.0.0.1/api/runners/usage"),
      {
        workspaceId: placed.workspaceId,
        userId: placed.owner,
        role: "admin",
        authenticatedAt: placed.now(),
        teamIds: [],
      },
    );
    const body = (await response!.json()) as {
      usage: Array<{ runnerId: string; preferredBecause: string | null }>;
    };
    expect(
      body.usage
        .map(({ runnerId, preferredBecause }) => ({ runnerId, preferredBecause }))
        .toSorted((a, b) => a.runnerId.localeCompare(b.runnerId)),
    ).toEqual([
      { runnerId: "own", preferredBecause: null },
      { runnerId: "second", preferredBecause: "can continue the agent's session" },
    ]);
  } finally {
    await placed.close();
  }
});

test("a moved run whose restoring runner is busy goes to another runner at once", async () => {
  const placed = await movingRun();
  try {
    const { previousRunnerId } = placed;
    const other = await insertRun(placed.db, {
      itemId: "item",
      now: placed.now(),
      status: "active",
    });
    await insertRunnerWork(placed.db, {
      runId: other.id,
      runnerId: "second",
      workspaceId: placed.workspaceId,
      commandId: "busy",
      leaseUntil: placed.now() + 60 * 60_000,
    });
    const restore = placed.restore({ second: "same" });
    expect(await placed.ids({ previousRunnerId, restore })).toEqual(["own", "second"]);
    await placed.tick(SESSION_GRACE_MS);
    await setRunner(placed.db, "gone", { lastSeenAt: 0 });
    expect(await placed.ids({ previousRunnerId, restore })).toEqual(["own", "second"]);
    await seed(placed.db, (q) =>
      q.orm.delete(q.t.runnerWork).where(eq(q.t.runnerWork.runId, other.id)),
    );
    expect(await placed.ids({ previousRunnerId, restore })).toEqual(["second", "own"]);
    expect(
      await placed.ids({ previousRunnerId, restore, reserved: new Map([["second", 1]]) }),
    ).toEqual(["own", "second"]);
  } finally {
    await placed.close();
  }
});

test("two items admitted to the same runner at once both start there", async () => {
  const placed = await placeItem();
  try {
    const { db } = placed;
    await insertStartedItem(db, {
      id: "sibling",
      workspaceId: placed.workspaceId,
      ownerUserId: placed.owner,
      now: placed.now(),
    });
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerCapacity).values({ runnerId: "own", capacity: 2 }),
    );
    const profile = { agent: "codex" as const, model: "implementation-model" };
    for (const itemId of ["item", "sibling"])
      expect(
        (
          await placed.placement.candidates({
            itemId,
            profile,
            role: "implementer",
            purpose: "work",
          })
        ).map((row) => row.id),
      ).toContain("own");
    for (const itemId of ["item", "sibling"])
      await db.transaction(function* (q) {
        return yield* placed.placement.startedSteps(q, {
          account: yield* boundAccountSteps(q, "own"),
          commandId: `command-${itemId}`,
          runnerId: "own",
          itemId,
          profile,
          role: "implementer",
          purpose: "work",
          startedAt: placed.now(),
        });
      });
    const started = await db.run((q) =>
      q.all(
        q.orm
          .select({ itemId: q.t.runnerExecutionUsage.itemId })
          .from(q.t.runnerExecutionUsage)
          .where(eq(q.t.runnerExecutionUsage.runnerId, "own")),
      ),
    );
    expect(started.map((row) => row.itemId).toSorted()).toEqual(["item", "sibling"]);
  } finally {
    await placed.close();
  }
});

test("only continuing implementer turns consider restoring, after the free session holder", async () => {
  const placed = await movingRun();
  try {
    const restore = placed.restore({ second: "same" });
    expect(await placed.ids({ restore })).toEqual(["own", "second"]);
    expect(await placed.ids({ previousRunnerId: "own", restore })).toEqual(["own", "second"]);
    expect(await placed.ids({ previousRunnerId: "gone", restore, role: "reviewer" })).toEqual([
      "own",
      "second",
    ]);
    expect(await placed.ids({ previousRunnerId: "gone", restore, purpose: "prepare" })).toEqual([
      "own",
      "second",
    ]);
    expect(placed.asked).toEqual(["second"]);
    expect(
      await placed.ids({ previousRunnerId: "own", restore, reserved: new Map([["own", 1]]) }),
    ).toEqual(["second", "own"]);
  } finally {
    await placed.close();
  }
});

test("fresh admission previews share the session grace period with execution", async () => {
  const placed = await placeItem();
  try {
    const run = await insertRun(placed.db, {
      itemId: "item",
      now: placed.now(),
      status: "active",
    });
    await insertRunnerWork(placed.db, {
      runId: run.id,
      runnerId: "second",
      workspaceId: placed.workspaceId,
      commandId: "busy",
      leaseUntil: placed.now() + 60 * 60_000,
    });
    const preview = async () =>
      (
        await placed.db.run((q) =>
          createRunnerPlacement({ store: placed.db, now: placed.now }).previewSteps!(q, {
            itemId: "item",
            profile: { agent: "codex", model: "implementation-model" },
            role: "implementer",
            purpose: "work",
            session: { runnerId: "second" },
          }),
        )
      ).map((row) => row.id);
    for (let waited = 0; waited < SESSION_GRACE_MS; waited += 30_000) {
      expect(await preview()).toEqual(["second"]);
      await placed.tick(30_000);
    }
    expect(await preview()).toEqual(["own", "second"]);
    expect(await placed.ids({ session: { runnerId: "second" } })).toEqual(["own", "second"]);
  } finally {
    await placed.close();
  }
});

test("an account at its usage limit takes no other item before its reset", async () => {
  const placed = await placeItem();
  try {
    const now = placed.now();
    await insertStartedItem(placed.db, {
      id: "other",
      workspaceId: placed.workspaceId,
      ownerUserId: placed.owner,
      now,
    });
    const ids = async () =>
      (
        await placed.placement.candidates({
          itemId: "other",
          profile: { agent: "codex", model: "implementation-model" },
          role: "implementer",
          purpose: "work",
        })
      ).map((row) => row.id);
    expect(await ids()).toEqual(expect.arrayContaining(["own", "second"]));
    await setAgentPolicy(placed.db, "own", { cooldownUntil: now + 60_000 });
    expect(await ids()).not.toContain("own");
    expect(await ids()).toContain("second");
  } finally {
    await placed.close();
  }
});

test("a missing agent runtime refuses only the affected runner and reports the startup problem", async () => {
  const placed = await placeItem();
  try {
    const at = placed.now();
    const { bindingId } = await placed.db.run((q) => boundAccountSteps(q, "second"));
    await recordAccountObservation(placed.db, {
      bindingId,
      source: "login_check",
      sourceId: "runtime",
      state: "runner_fault",
      observedAt: at,
      now: at,
    });
    const rejected: PlacementRefusal[] = [];
    expect(
      await placed.ids({
        previousRunnerId: "second",
        onRejected: (refusal) => rejected.push(refusal),
      }),
    ).toEqual(["own"]);
    expect(rejected).toContainEqual(
      expect.objectContaining({
        runnerId: "second",
        code: "runner_fault",
        detail: "the agent runtime is unavailable on this runner",
      }),
    );
  } finally {
    await placed.close();
  }
});

test("a pinned implementer leaves a runner whose skills fault and disabled account leave no usable binding", async () => {
  const placed = await placeItem();
  try {
    const at = placed.now();
    const faulty = await placed.db.run((q) => boundAccountSteps(q, "second"));
    const spare = await createAgentAccount(placed.db, {
      workspaceId: placed.workspaceId,
      ownerUserId: placed.owner,
      agent: "codex",
      label: "Spare",
      now: at,
    });
    await bindAgentAccount(placed.db, {
      workspaceId: placed.workspaceId,
      userId: placed.owner,
      accountId: spare.id,
      runnerId: "second",
      now: at,
    });
    await seed(placed.db, (q) =>
      q.orm.update(q.t.agentAccount).set({ enabled: 0 }).where(eq(q.t.agentAccount.id, spare.id)),
    );
    const observation = { bindingId: faulty.bindingId, source: "result" as const, now: at };
    await recordAccountObservation(placed.db, {
      ...observation,
      sourceId: "faulted",
      observedAt: at,
      state: "runner_fault",
    });
    const rejected: PlacementRefusal[] = [];
    expect(
      await placed.ids({
        previousRunnerId: "second",
        onRejected: (refusal) => rejected.push(refusal),
      }),
    ).toEqual(["own"]);
    expect(rejected).toContainEqual(
      expect.objectContaining({
        runnerId: "second",
        code: "runner_fault",
        detail: "runner can't read the agent account's skills folder",
      }),
    );
    expect(rejected.every((refusal) => refusal.until === undefined)).toBe(true);
    await recordAccountObservation(placed.db, {
      ...observation,
      sourceId: "recovered",
      observedAt: at + 1,
      state: "ok",
      clears: ["runner"],
    });
    expect(await placed.ids({ previousRunnerId: "second" })).toEqual(["second", "own"]);
  } finally {
    await placed.close();
  }
});

async function placeStartedWork(input: {
  via: "form" | "api";
  starter?: "member" | "admin";
  repository?: string | null;
}) {
  const store = await tempStore();
  const { db } = store;
  const now = Date.now();
  const workspace = workspaceId();
  const people = { starter: workspaceId(), colleague: workspaceId(), admin: workspaceId() };
  const roles = { starter: input.starter ?? "member", colleague: "member", admin: "admin" };
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: workspace, linearOrganizationId: null, name: "Acme", createdAt: now }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values(
        Object.entries(people).map(([name, id], index) => ({
          id,
          linearUserId: null,
          githubId: index + 1,
          name,
          email: `${name}@example.invalid`,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values(
        Object.entries(people).map(([name, userId]) => ({
          workspaceId: workspace,
          userId,
          role: roles[name as keyof typeof roles],
          source: "invite",
          active: 1,
          checkedAt: now,
        })),
      ),
    (q) =>
      q.orm.insert(q.t.workspaceUserTeam).values(
        Object.values(people).map((userId) => ({
          workspaceId: workspace,
          userId,
          teamId: standaloneTeamId(workspace),
        })),
      ),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: now,
      }),
    (q) =>
      q.orm.insert(q.t.workspaceRepository).values({
        workspaceId: workspace,
        teamId: standaloneTeamId(workspace),
        repository: "acme/widgets",
      }),
  );
  for (const [id, ownerUserId] of [
    ["starter-box", people.starter],
    ["colleague-box", people.colleague],
    ["admin-box", people.admin],
  ] as const)
    await insertRunner(db, {
      id,
      workspaceId: workspace,
      ownerUserId,
      isolation: ownerUserId === people.starter ? "issue_vm" : "none",
      createdAt: now,
      lastSeenAt: now,
    });
  const brief = {
    title: "Sort widgets by colour",
    brief: "Add a colour sort to the widget list.",
    repository: input.repository === undefined ? "acme/widgets" : input.repository,
    mode: "code" as const,
  };
  let itemId: string;
  if (input.via === "form") {
    const response = (await handleWorkRequest(
      new Request(`http://paws.test${WORK_API_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientToken: "form-1",
          acceptanceCriteria: "",
          ...brief,
          repository: brief.repository ?? "",
        }),
      }),
      {
        store: db,
        principal: {
          workspaceId: workspace,
          userId: people.starter,
          role: roles.starter,
          authenticatedAt: now,
          teamIds: [standaloneTeamId(workspace)],
        },
      },
    ))!;
    expect(response.status).toBe(201);
    itemId = ((await response.json()) as { itemId: string }).itemId;
  } else {
    const actor = { workspaceId: workspace, userId: people.starter };
    const saved = await saveWork(db, { actor, idempotencyKey: "api-1", ...brief });
    if (!saved.ok) throw new Error(saved.refusal.message);
    const started = await startWork(db, { actor, itemId: saved.item.id });
    if (!started.ok) throw new Error(started.refusal.message);
    itemId = started.item.id;
  }
  const placement = createRunnerPlacement({ store: db, now: () => now });
  return {
    db,
    close: store.close,
    itemId,
    people,
    workspace,
    placement,
    async place(request: Partial<PlacementRequest> = {}) {
      const rejected: PlacementRefusal[] = [];
      const offered = await placement.candidates({
        itemId,
        profile: { agent: "codex", model: "implementation-model" },
        role: "implementer",
        purpose: "work",
        onRejected: (refusal) => rejected.push(refusal),
        ...request,
      });
      return { offered: offered.map((row) => row.id), rejected };
    },
  };
}

test("work started in Paws with no issue is placed on the starter's issue VM runner", async () => {
  const started = await placeStartedWork({ via: "api" });
  try {
    const item = await started.db.run((q) =>
      q.one(q.orm.select().from(q.t.workItem).where(eq(q.t.workItem.id, started.itemId))),
    );
    expect(item).toMatchObject({ sessionKey: null, ownerUserId: started.people.starter });
    expect((await started.place()).offered).toEqual(["starter-box"]);
    expect(
      (
        await started.place({
          role: "reviewer",
          profile: { agent: "codex", model: "review-model" },
        })
      ).offered,
    ).toEqual(["starter-box"]);
    const need = await started.placement.setupNeed!({
      itemId: started.itemId,
      profile: { agent: "codex", model: "implementation-model" },
      role: "implementer",
      purpose: "work",
    });
    expect(need).toBeNull();
  } finally {
    await started.close();
  }
});

for (const via of ["form", "api"] as const)
  for (const starter of ["member", "admin"] as const)
    test(`work an ${starter} starts with no issue from the ${via === "form" ? "New work form" : "start API"} never lands on another member's runner, an admin's included`, async () => {
      const started = await placeStartedWork({ via, starter });
      try {
        const { offered, rejected } = await started.place();
        expect(offered).toEqual(["starter-box"]);
        expect(
          rejected
            .map(({ runnerId, code }) => [runnerId, code])
            .sort(([left], [right]) => left!.localeCompare(right!)),
        ).toEqual([
          ["admin-box", "not_yours"],
          ["colleague-box", "not_yours"],
        ]);
        await setRunner(started.db, "starter-box", { status: "revoked", revokedAt: Date.now() });
        expect((await started.place()).offered).toEqual([]);
      } finally {
        await started.close();
      }
    });

test("work started with no issue and no repository is still placed only on the starter's runner", async () => {
  const started = await placeStartedWork({ via: "api", repository: null });
  try {
    expect((await started.place()).offered).toEqual(["starter-box"]);
  } finally {
    await started.close();
  }
});

test("work started with no issue may use another member's issue VM runner", async () => {
  const started = await placeStartedWork({ via: "api" });
  try {
    await setIsolation(started.db, "colleague-box", "issue_vm");
    expect((await started.place()).offered).toEqual(["colleague-box", "starter-box"]);
  } finally {
    await started.close();
  }
});

test("work started with no issue is not placed once its starter loses access", async () => {
  const started = await placeStartedWork({ via: "api" });
  try {
    await seed(started.db, (q) =>
      q.orm
        .update(q.t.workspaceMember)
        .set({ active: 0 })
        .where(eq(q.t.workspaceMember.userId, started.people.starter)),
    );
    await expect(started.place()).rejects.toMatchObject({
      missing: { missing: "access_pending", access: "workspace", denied: true },
    });
  } finally {
    await started.close();
  }
});

test("work saved in Paws but not started is not placed", async () => {
  const started = await placeStartedWork({ via: "api" });
  try {
    const actor = { workspaceId: started.workspace, userId: started.people.starter };
    const saved = await saveWork(started.db, {
      actor,
      idempotencyKey: "api-unstarted",
      title: "Later",
      brief: "Not started yet.",
      repository: "acme/widgets",
      mode: "code",
    });
    if (!saved.ok) throw new Error(saved.refusal.message);
    await expect(started.place({ itemId: saved.item.id })).rejects.toMatchObject({
      missing: { missing: "session_missing" },
    });
  } finally {
    await started.close();
  }
});

test("a runner in the starter's workspace may work on started work, and no other workspace may", async () => {
  const started = await placeStartedWork({ via: "api" });
  try {
    const now = Date.now();
    await seed(
      started.db,
      (q) =>
        q.orm.insert(q.t.run).values({
          id: "run",
          itemId: started.itemId,
          kind: "implement",
          agent: "codex",
          status: "active",
          createdAt: now,
          updatedAt: now,
        }),
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ currentRunId: "run", state: "running" })
          .where(eq(q.t.workItem.id, started.itemId)),
    );
    const work = createRunnerWork({
      store: started.db,
      keyId: "test",
      privateKey: generateKeyPairSync("ed25519").privateKey,
      eventKey: Buffer.alloc(32, 7),
    });
    const scoped = await work.scope("run", started.workspace);
    expect(scoped.item.id).toBe(started.itemId);
    expect(scoped.repository).toMatchObject({ owner: "acme", repo: "widgets" });
    await expect(work.scope("run", workspaceId())).rejects.toThrow(
      "Run is outside the runner workspace repository access.",
    );
    await seed(
      started.db,
      (q) => q.orm.delete(q.t.workspaceRepository),
      (q) => q.orm.delete(q.t.repositoryCatalog),
    );
    await expect(work.scope("run", started.workspace)).rejects.toThrow(
      "Run is outside the runner workspace repository access.",
    );
  } finally {
    await started.close();
  }
});
