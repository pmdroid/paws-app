import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { RunnerCapacityWait, RunnerRepositoryRefused, RunnerUpgradeWait } from "../src/core";
import { beginImplementRun, recordFallbackAttemptSteps, type Db } from "../src/db";
import { createRemoteAgentRunner } from "../src/runner-backend";
import { createRunnerHealth } from "../src/runner-health";
import type { PlacementRefusal, RunnerPlacement } from "../src/runner-placement";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork } from "../src/runner-work";
import { tempStore } from "./pglite";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { workspaceWithRunners } from "./runner-slot-fixture";

const UPGRADING = { code: "upgrading", detail: "claude is updating on this runner" } as const;
const HOST_UPGRADE = {
  code: "upgrading",
  detail: "upgrading to 0.1.139",
  eligibilityReason: "upgrading",
} as const;
const profile = { agent: "claude" as const, model: "opus" };

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function start(
  refuse: (runners: { a: string; b: string }) => PlacementRefusal[],
  options: { offerB?: boolean; excludeB?: boolean; repository?: boolean } = {},
) {
  const store = await tempStore();
  close = store.close;
  const db: Db = store.db;
  const { pair, queue, workspace } = await workspaceWithRunners(db);
  const runners = {
    a: await pair("pascal-paws-1", 1, null),
    b: await pair("pascal-paws-2", 1, null),
  };
  await queue("item");
  const { item, run } = await beginImplementRun(db, "item", Date.now());
  const input = {
    itemId: item.id,
    runId: run.id,
    role: "implementer" as const,
    profile,
    pawsRoot: "/unused",
    worktreePath: "/unused",
    prompt: "Continue",
  };
  if (options.excludeB)
    await db.transaction((q) =>
      recordFallbackAttemptSteps(q, {
        runId: run.id,
        callId: `implementer:work:${run.id}`,
        policyKey: JSON.stringify([["claude", "opus", null], null, null]),
        outcome: "failed",
        runnerId: runners.b,
        excludedKey: runners.b,
        now: Date.now(),
      }),
    );
  const placement = {
    candidates: async (request) => {
      for (const refusal of refuse(runners)) request.onRejected?.(refusal);
      return options.offerB ? [{ id: runners.b, workspaceId: workspace.id }] : [];
    },
    repositoryRefusals: async () =>
      options.repository
        ? {
            repository: "pmdroid/paws-app",
            refusals: [
              {
                runnerId: runners.a,
                runnerName: "pascal-paws-1",
                code: "repository_admin",
                allowed: [],
              },
            ],
          }
        : null,
  } as Partial<RunnerPlacement> as RunnerPlacement;
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
  });
  const backend = createRemoteAgentRunner({
    store: db,
    instanceId: await runnerFixtureInstance(db),
    work,
    results: createRunnerResults({ store: db, work }),
    health: createRunnerHealth({ store: db, work }),
    placement,
    fetchCandidate: async () => {
      throw new Error("A refused placement must not fetch a candidate");
    },
  });
  return backend
    .forItem(item.id)(input)
    .then(
      () => null,
      (error: unknown) => error,
    );
}

test("every runner upgrading holds the start instead of failing it", async () => {
  const error = await start(({ a, b }) => [
    { runnerId: a, ...UPGRADING },
    { runnerId: b, ...UPGRADING },
  ]);
  expect(error).toBeInstanceOf(RunnerCapacityWait);
});

test("an upgrading runner holds the start when the only other runner failed the last attempt", async () => {
  const error = await start(({ a }) => [{ runnerId: a, ...UPGRADING }], {
    offerB: true,
    excludeB: true,
  });
  expect(error).toBeInstanceOf(RunnerCapacityWait);
  expect((error as Error).message).toContain("claude is updating on this runner");
});

test("a runner upgrading its host names the runner and the version it waits for", async () => {
  const error = await start(({ a, b }) => [
    { runnerId: a, ...HOST_UPGRADE },
    {
      runnerId: b,
      code: "auth_expired",
      detail: "auth-expired",
      eligibilityReason: "auth-expired",
    },
  ]);
  expect(error).toBeInstanceOf(RunnerUpgradeWait);
  expect((error as Error).message).toBe(
    "Waiting for pascal-paws-1 to finish upgrading to 0.1.139. It switches when its running work ends. pascal-paws-2: auth-expired.",
  );
});

test("a mix of upgrading and full runners holds the start", async () => {
  const error = await start(({ a, b }) => [
    { runnerId: a, ...UPGRADING },
    { runnerId: b, code: "no_free_capacity", detail: "runner has no free slot" },
  ]);
  expect(error).toBeInstanceOf(RunnerCapacityWait);
});

test("every runner lacking repository access asks with the repository question", async () => {
  const error = await start(
    ({ a, b }) => [
      { runnerId: a, code: "other", detail: "repository not allowed on the runner's page" },
      { runnerId: b, code: "other", detail: "repository not allowed on the runner's page" },
    ],
    { repository: true },
  );
  expect(error).toBeInstanceOf(RunnerRepositoryRefused);
});
