import { fixtureRepositoryConfig, useFixtureAgents } from "./fixture-agents";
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
import { waitFor } from "./wait-for";
import { offerFixtureModels, seed } from "./pglite-fixtures";
import { pgliteDb } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

test("a steady-state scheduler tick over 20 queued items stays within its query budget", async () => {
  let queries = 0;
  const pg = await pgliteDb({
    logger: {
      logQuery() {
        queries++;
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
    for (let index = 0; index < 20; index++) await queue(`item-${index}`);
    const clock = new FakeClock(NOW);
    const jobs = new JobLoop(db, clock);
    const admission = workspaceAdmission(db);
    const root = mkdtempSync("/tmp/pas-4068-profile-");
    const settings = useMemorySettings(root);
    useFixtureAgents(root, {
      implementer: { agent: "claude", model: "unavailable" },
      reviewer: { agent: "claude", model: null },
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
      readRepositoryConfig: fixtureRepositoryConfig,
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
    // Why: Paws reads each repository's paws.yaml once ahead of a start, and each read looks at the queue again.
    const reads = orchestrator as unknown as {
      repositoryAdmissions: Map<string, unknown>;
      repositoryReads: Set<string>;
    };
    await waitFor(async () => {
      await orchestrator.reconcileExecution();
      return reads.repositoryAdmissions.size === 20 && reads.repositoryReads.size === 0;
    });
    await registerScheduler(jobs, () => orchestrator.reconcileExecution(), NOW);
    try {
      const counts: number[] = [];
      for (let index = 0; index < 5; index++) {
        queries = 0;
        assert.equal((await jobs.tick())?.queue, "scheduler.tick");
        counts.push(queries);
        clock.advance(30_000);
      }
      assert.equal((await listItemHolds(db)).length, 20);
      const steady = Math.max(...counts.slice(2));
      assert(steady <= 1_300, `A steady-state tick sent ${steady} queries (${counts.join(", ")})`);
    } finally {
      await orchestrator.shutdown();
      settings.release();
      rmSync(root, { recursive: true, force: true });
    }
  } finally {
    await pg.$client.close();
  }
}, 300_000);
