import { eq } from "drizzle-orm";
import { createFakeGitReader } from "../src/closeout-spec";
import { readMirrorRepositoryConfig } from "../src/repository-config";
import { expect, test } from "bun:test";
import { JobLoop, insertQueuedItem, OutboxDispatcher, listJobs, syncSteps } from "../src/db";
import { Orchestrator } from "../src/loop";
import { deadlineClock } from "./deadline-clock";
import { workspaceAdmission } from "./fake-workspace";
import { fixtureRepositoryConfig } from "./fixture-agents";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed, withInstalledAgents } from "./pglite-fixtures";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";
import { waitFor } from "./wait-for";

test("four hung repository reads free their slots and a fifth item starts", async () => {
  const { db, close } = await tempStore();
  const { pair, queue } = await workspaceWithRunners(db);
  const runnerId = await pair("vm", 1, null);
  for (const id of ["a", "b", "c", "d", "e"]) await queue(id);
  const { clock, advance } = deadlineClock(60_000);
  advance(NOW - clock.now());
  const gate = Promise.withResolvers<void>();
  const signals: (AbortSignal | undefined)[] = [];
  const loop = new Orchestrator({
    store: withInstalledAgents(db),
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: tempHome(),
    scheduling: async () => ({}),
    itemRunners: () =>
      syncSteps(() => ({
        agent: "claude",
        agentLabel: "Claude",
        repository: REPOSITORY,
        runners: [{ id: runnerId, name: "vm", rejection: null, hostConfig: null }],
      })),
    readRepositoryConfig: async (mirror: string, commit?: string, signal?: AbortSignal) => {
      signals.push(signal);
      if (signals.length <= 4) await gate.promise;
      return fixtureRepositoryConfig(mirror, commit);
    },
  });
  try {
    await loop.reconcileExecution();
    await waitFor(() => signals.length === 4);
    advance(59_999);
    expect(signals.some((signal) => signal?.aborted)).toBe(false);
    await seed(db, (q) =>
      q.orm.update(q.t.runner).set({ lastSeenAt: clock.now() }).where(eq(q.t.runner.id, runnerId)),
    );
    advance(1);
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
    const start = await waitFor(async () =>
      (await listJobs(db)).find((job) => job.queue === "item.start"),
    );
    expect(start?.payload).toMatchObject({ itemId: "e" });
    advance(29_999);
    await loop.reconcileExecution();
    expect(signals).toHaveLength(5);
    advance(1);
    await loop.reconcileExecution();
    await waitFor(() => signals.length > 5);
  } finally {
    gate.resolve();
    await loop.shutdown();
    await close();
  }
});

test("a shared repository read can be retried after timeout and finish just before the deadline", async () => {
  const timer = deadlineClock(60_000);
  const git = createFakeGitReader();
  const fetch = git.fetchOriginMain;
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  git.fetchOriginMain = async (repo) => {
    calls++;
    await gate.promise;
    return fetch(repo);
  };
  const read = () => readMirrorRepositoryConfig("mirror", git);
  const expired = Promise.allSettled([read(), read()]);
  try {
    expect(timer.pending()).toBeGreaterThan(0);
    timer.advance(60_000);
    expect(await expired).toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
    const retry = read();
    timer.advance(59_999);
    gate.resolve();
    expect((await retry).mainCommit).toBe(git.commit);
    expect(calls).toBe(2);
  } finally {
    gate.resolve();
  }
});

test("requestExecution releases its queued follow-up when the first pass stalls", async () => {
  const { db, close } = await tempStore();
  const { clock, advance } = deadlineClock(600_000);
  const gate = Promise.withResolvers<void>();
  let passes = 0;
  const loop = new Orchestrator({
    store: withInstalledAgents(db),
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    readRepositoryConfig: fixtureRepositoryConfig,
    clock,
    pawsRoot: tempHome(),
    scheduling: async () => {
      if (++passes === 1) await gate.promise;
      return {};
    },
  });
  try {
    loop.requestExecution();
    await waitFor(() => passes === 1);
    loop.requestExecution();
    await insertQueuedItem(db, { id: "next", now: 1 });
    advance(599_999);
    expect(passes).toBe(1);
    advance(1);
    await waitFor(async () => (await listJobs(db)).some((job) => job.queue === "item.start"));
    expect(passes).toBe(2);
  } finally {
    gate.resolve();
    await loop.shutdown();
    await close();
  }
});
