import { expect, test } from "bun:test";
import { postgresDb } from "../src/db";
import { itemOwnerHasEligibleRunnerSteps, itemRunnerVerdictsSteps } from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { offerFixtureModels } from "./pglite-fixtures";
import { pgliteDb } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

test("scheduler dispatch reads account readiness once for each eligibility and model check", async () => {
  let readinessReads = 0;
  const pg = await pgliteDb({
    logger: {
      logQuery(sql) {
        if (
          sql.includes('from "agent_account_binding"') &&
          sql.includes('left join "runner_account_capability"')
        )
          readinessReads++;
      },
    },
  });
  const db = postgresDb(pg);
  try {
    const { pair, queue } = await workspaceWithRunners(db);
    const runners: string[] = [];
    for (let index = 0; index < 3; index++) {
      const runner = await pair(`runner-${index}`, 1, null);
      await offerFixtureModels(db, runner, "claude", ["sonnet"], NOW);
      runners.push(runner);
    }
    const pass = async () => {
      readinessReads = 0;
      const seen = new Set<string>();
      await dispatch(db, {
        now: NOW,
        admission: workspaceAdmission(db),
        ownerHasRunner: (q, itemId) =>
          itemOwnerHasEligibleRunnerSteps(q, { itemId, agent: "claude", now: NOW }),
        itemRunners: function* (q, itemId) {
          const model = itemId === "different-model" ? "unavailable" : "sonnet";
          const verdicts = yield* itemRunnerVerdictsSteps(q, db, {
            itemId,
            agent: "claude",
            model,
            now: NOW,
          });
          expect(
            verdicts?.runners
              .filter((runner) => runner.rejection === null)
              .map((r) => r.id)
              .sort(),
          ).toEqual(model === "sonnet" ? [...runners].sort() : []);
          seen.add(itemId);
          return verdicts;
        },
      });
      return { reads: readinessReads, items: seen.size };
    };

    await queue("different-model");
    await queue("item-1");
    expect(await pass()).toEqual({ reads: 6, items: 2 });
    for (let index = 2; index < 20; index++) await queue(`item-${index}`);
    const larger = await pass();
    expect(larger.reads).toBe(6);
    expect(larger.items).toBeGreaterThan(15);
  } finally {
    await pg.$client.close();
  }
});
