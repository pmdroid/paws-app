import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import { JobLoop, OutboxDispatcher, syncSteps, type WorkItemRecord } from "../src/db";
import { Orchestrator, type OrchestratorOptions } from "../src/loop";
import { fixtureRepositoryConfig } from "./fixture-agents";
import { tempHome } from "./helpers";
import { seed, withInstalledAgents } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function setup() {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const { queue, workspace, userId } = await workspaceWithRunners(db);
  await queue("one");
  await seed(db, (q) =>
    q.orm.insert(q.t.issueVm).values({
      ...{ id: "vm", workspaceId: workspace.id, itemId: "one", memberUserId: userId },
      ...{ provider: "fixture", state: "asleep", createdAt: NOW, stateAt: NOW },
    }),
  );
  const asked: string[] = [];
  const issueVm: OrchestratorOptions["issueVm"] = (_q, itemId) =>
    syncSteps(() => {
      asked.push(itemId);
      return { wait: "Waiting for its issue VM to wake" };
    });
  const clock = new FakeClock(NOW);
  const orchestrator = new Orchestrator({
    ...{ store: withInstalledAgents(db), clock, pawsRoot: tempHome(), repositories: [], issueVm },
    readRepositoryConfig: fixtureRepositoryConfig,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
  });
  cleanups.push(() => orchestrator.shutdown());
  const set = (state: WorkItemRecord["state"], more: { cancelRequested?: number } = {}) =>
    seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state, ...more })
        .where(eq(q.t.workItem.id, "one")),
    );
  return { db, asked, set, forCheck: () => orchestrator.issueVmForCheck("one") };
}

test("a check wakes the VM of its work", async () => {
  const { set, asked, forCheck } = await setup();
  await set("verifying");
  expect(await forCheck()).toBe("Waiting for its issue VM to wake");
  expect(asked).toEqual(["one"]);
});

test("while a person is asked about the wait, the check waits and no VM is asked for", async () => {
  const { set, asked, forCheck } = await setup();
  await set("awaiting_input");
  expect(await forCheck()).toBe("Waiting for its issue VM to be ready");
  expect(asked).toEqual([]);
});

test("work that was stopped or is over gets no VM for a check", async () => {
  const { set, asked, forCheck } = await setup();
  await set("completed");
  expect(await forCheck()).toBeNull();
  await set("verifying", { cancelRequested: 1 });
  expect(await forCheck()).toBeNull();
  expect(asked).toEqual([]);
});

test("a check waits while nobody is signed in to the agent of its work", async () => {
  const { db, set, asked, forCheck } = await setup();
  await set("verifying");
  await seed(db, (q) => q.orm.update(q.t.issueVm).set({ state: "deleted" }));
  expect(await forCheck()).toBe("Waiting for the account of its agent");
  expect(asked).toEqual(["one"]);
});
