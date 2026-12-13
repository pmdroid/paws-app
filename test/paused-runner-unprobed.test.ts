import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  listAgentBindings,
  removeAgentBinding,
  updateRunnerStatus,
  type RunnerHostRefusal,
} from "../src/db";
import { itemRunnerVerdictsSteps } from "../src/runner-placement";
import { tempStore } from "./pglite";
import { offerFixtureModels, reportFixtureBindings, seed } from "./pglite-fixtures";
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
  const verdict = async (model = "opus") =>
    (await db.run((q) =>
      itemRunnerVerdictsSteps(q, db, { itemId: "item", agent: "claude", model, now: NOW }),
    ))!.runners.find(({ id }) => id === runnerId)!;
  const refusals = async () => {
    const reported: RunnerHostRefusal[][] = [];
    await pass(reported);
    return reported.flat();
  };
  return { db, runnerId, accountId: binding!.accountId, verdict, refusals };
}

test("a paused runner without a model catalog reads paused when resuming would bind an account", async () => {
  const { verdict, refusals } = await pausedUnprobedRunner();
  expect(await verdict()).toMatchObject({ rejection: "paused", code: "paused", hostConfig: null });
  expect((await refusals()).filter(({ kind }) => kind === "sign-in")).toEqual([]);
});

test("a paused runner whose catalog lacks the model is still refused for the model", async () => {
  const { db, runnerId, verdict } = await pausedUnprobedRunner();
  await offerFixtureModels(db, runnerId, "claude", ["sonnet"], NOW);
  expect((await verdict()).code).not.toBe("paused");
  expect(await verdict("sonnet")).toMatchObject({ rejection: "paused", code: "paused" });
});

test("a paused runner whose owner has no signed-in account still reads not signed in", async () => {
  const { db, accountId, verdict, refusals } = await pausedUnprobedRunner();
  await seed(db, (q) =>
    q.orm.delete(q.t.secret).where(eq(q.t.secret.name, `agent-account-${accountId}`)),
  );
  expect(await verdict()).toMatchObject({
    rejection: "agent not signed in",
    hostConfig: "sign-in",
  });
  expect((await refusals()).map(({ kind }) => kind)).toContain("sign-in");
});
