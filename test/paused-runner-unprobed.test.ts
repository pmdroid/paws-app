import { afterEach, expect, test } from "bun:test";
import {
  listAgentBindings,
  removeAgentBinding,
  updateRunnerStatus,
  type RunnerHostRefusal,
} from "../src/db";
import { itemRunnerVerdictsSteps } from "../src/runner-placement";
import { tempStore } from "./pglite";
import { reportFixtureBindings, seed } from "./pglite-fixtures";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const closeStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeStores.splice(0)) await close();
});

async function pausedUnprobedRunner() {
  const { db, close } = await tempStore();
  closeStores.push(close);
  const { pair, queue, pass, workspace, userId } = await workspaceWithRunners(db);
  const runnerId = await pair("upcloud", 1, null);
  const actor = { workspaceId: workspace.id, userId, runnerId };
  await updateRunnerStatus(db, { ...actor, status: "paused", now: NOW });
  const [binding] = await listAgentBindings(db, workspace.id);
  await removeAgentBinding(db, { ...actor, bindingId: binding!.id, now: NOW });
  await reportFixtureBindings(db, workspace.id, runnerId, NOW);
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerAgent).values({
      runnerId,
      agent: "claude",
      version: "0.115.0",
      status: "current",
      reportedAt: NOW,
    }),
  );
  await queue("item");
  const verdict = async () =>
    (await db.run((q) =>
      itemRunnerVerdictsSteps(q, db, { itemId: "item", agent: "claude", model: "opus", now: NOW }),
    ))!.runners.find(({ id }) => id === runnerId)!;
  const refusals = async () => {
    const reported: RunnerHostRefusal[][] = [];
    await pass(reported);
    return reported.flat();
  };
  return { verdict, refusals };
}

test("a paused runner without a model catalog reads paused when resuming would bind an account", async () => {
  const { verdict, refusals } = await pausedUnprobedRunner();
  expect(await verdict()).toMatchObject({ rejection: "paused", code: "paused", hostConfig: null });
  expect((await refusals()).filter(({ kind }) => kind === "sign-in")).toEqual([]);
});
