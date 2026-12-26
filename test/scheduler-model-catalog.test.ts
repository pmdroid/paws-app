import { writeAgentSettings } from "./fixture-agent-defaults";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { useMemorySettings } from "../src/config";
import { Orchestrator } from "../src/loop";
import { createRunnerModels } from "../src/runner-models";
import { itemOwnerScopeSteps } from "../src/runner-placement";
import { createRunnerWork } from "../src/runner-work";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import { JobLoop, OutboxDispatcher, listItemHolds, postgresDb, syncSteps } from "../src/db";
import { issueVmPlacementSteps } from "../src/issue-vm";
import { registerScheduler } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { offerFixtureModels, seed } from "./pglite-fixtures";
import { pgliteDb } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

test("scheduler ticks read one model catalog per owner without retaining it across ticks", async () => {
  let catalogReads = 0;
  const pg = await pgliteDb({
    logger: {
      logQuery(sql) {
        if (sql.includes('from "agent_model_catalog"')) catalogReads++;
      },
    },
  });
  const db = postgresDb(pg);
  try {
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    for (let index = 0; index < 3; index++) {
      const runner = await pair(`runner-${index}`, 1, null);
      await offerFixtureModels(db, runner, "claude", ["opus", "sonnet", "haiku"], NOW);
    }
    const revoked = await pair("revoked-host", 1, null);
    await seed(
      db,
      (q) =>
        q.orm
          .update(q.t.runner)
          .set({ status: "revoked", revokedAt: NOW })
          .where(eq(q.t.runner.id, revoked)),
      (q) =>
        q.orm.insert(q.t.vmHost).values({ runnerId: revoked, updatedAt: NOW, updatedBy: userId }),
    );
    const items = 10;
    for (let index = 0; index < items; index++) await queue(`item-${index}`);
    const clock = new FakeClock(NOW);
    const jobs = new JobLoop(db, clock);
    const admission = workspaceAdmission(db);
    const root = mkdtempSync("/tmp/pas-3195-profile-");
    const settings = useMemorySettings(root);
    await writeAgentSettings(root, {
      defaults: {
        implementer: { agent: "claude", model: "unavailable" },
        reviewer: { agent: "claude", model: null },
      },
    });
    const models = createRunnerModels({
      store: db,
      work: createRunnerWork({
        store: db,
        keyId: "fixture",
        privateKey: generateKeyPairSync("ed25519").privateKey,
        eventKey: Buffer.alloc(32),
      }),
    });
    const runtimeClock = new FakeClock(NOW);
    const orchestrator = new Orchestrator({
      store: db,
      jobs,
      clock: runtimeClock,
      pawsRoot: root,
      outbox: new OutboxDispatcher(db, runtimeClock),
      admission,
      itemRunners: (_q, _itemId, profile) =>
        syncSteps(() => ({
          repository: null,
          agent: profile.agent,
          model: profile.model ?? null,
          runners: [],
        })),
      issueVm: (q, itemId, now) =>
        issueVmPlacementSteps(q, {
          workspaceId: workspace.id,
          itemId,
          memberUserId: userId,
          repository: { kind: "none" },
          providers: ["host"],
          now,
        }),
      modelCatalogs: function* (q: Parameters<typeof itemOwnerScopeSteps>[0], itemId: string) {
        const scope = yield* itemOwnerScopeSteps(q, itemId);
        return scope
          ? yield* models.readSteps(q, {
              workspaceId: scope.workspaceId,
              userId: scope.ownerUserId,
            })
          : null;
      },
    });
    await registerScheduler(jobs, () => orchestrator.reconcileExecution(), NOW);
    try {
      const samples: number[] = [];
      for (let index = 0; index < 40; index++) {
        catalogReads = 0;
        const start = performance.now();
        assert.equal((await jobs.tick())?.queue, "scheduler.tick");
        samples.push(performance.now() - start);
        assert.equal(catalogReads, 1);
        clock.advance(150_000);
      }
      assert.equal((await listItemHolds(db)).length, items);
      const average = (values: number[]) =>
        values.reduce((sum, value) => sum + value, 0) / values.length;
      const initial = average(samples.slice(0, 10));
      for (let offset = 10; offset < samples.length; offset += 10) {
        const current = average(samples.slice(offset, offset + 10));
        assert(
          current <= initial * 3,
          `Ticks ${offset + 1}–${offset + 10} averaged ${current} ms (first 10: ${initial} ms)`,
        );
      }
    } finally {
      await orchestrator.shutdown();
      settings.release();
      rmSync(root, { recursive: true, force: true });
    }
  } finally {
    await pg.$client.close();
  }
}, 300_000);
