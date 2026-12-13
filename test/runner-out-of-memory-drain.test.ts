import { generateKeyPairSync } from "node:crypto";
import { expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { updateRunnerStatusSteps, type Db } from "../src/db";
import type { RunnerCommand, RunnerResult } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork, type RunnerWork } from "../src/runner-work";
import { describeSharedPglite } from "./pglite-fixtures";
import { seedRunner, seedWork } from "./runner-rows";

function command(runId: string): RunnerCommand {
  return {
    type: "checks",
    id: `command-${runId}`,
    runnerId: "box",
    workspaceId: "acme",
    issuedAt: 0,
    expiresAt: 1,
    runId,
    itemId: "item",
    generation: 1,
    repository: {
      owner: "acme",
      repo: "fixture",
      remoteUrl: "https://github.com/acme/fixture.git",
      baseSha: "a".repeat(40),
    },
    profile: { agent: "claude" },
    prompt: "checks",
  } as unknown as RunnerCommand;
}

function harness(db: Db) {
  let current = command("run-a");
  const fake = {
    *authorizeSteps() {
      yield* [];
      return { command: current, branch: "paws/item" };
    },
  } as unknown as RunnerWork;
  const results = createRunnerResults({ store: db, work: fake, now: () => 1_000 });
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => 2_000,
  });
  return {
    finish: (runId: string) => work.finish(runId, 1),
    submit(runId: string, extra: Partial<RunnerResult> = {}) {
      current = command(runId);
      return results.submit({
        runnerId: "box",
        runId,
        generation: 1,
        token: "token",
        result: {
          executionId: "01K00000000000000000000000",
          commandId: current.id,
          role: "implementer",
          stopReason: "end_turn",
          timedOut: false,
          cancelled: false,
          authRequired: false,
          agentExited: true,
          ...extra,
        },
      });
    },
  };
}

async function standing(db: Db) {
  return db.run(function* (q) {
    const { runner, workspaceAccessAudit: audit } = q.t;
    const row = yield* q.one(
      q.orm.select({ status: runner.status }).from(runner).where(eq(runner.id, "box")),
    );
    const audits = yield* q.all(
      q.orm
        .select({ action: audit.action, userId: audit.userId })
        .from(audit)
        .where(eq(audit.subject, "box"))
        .orderBy(asc(audit.id)),
    );
    return { status: row!.status, audits };
  });
}

const outOfMemory = { failureReason: "out_of_memory" as const };

describeSharedPglite((store) => {
  test("an out-of-memory result drains a busy runner until its last work ends", async () => {
    const db = store();
    await seedRunner(db, "box");
    await seedWork(db, "run-a", "box");
    await seedWork(db, "run-b", "box");
    const { submit, finish } = harness(db);
    await submit("run-a", outOfMemory);
    expect(await standing(db)).toEqual({
      status: "draining",
      audits: [{ action: "runner.draining", userId: null }],
    });
    await finish("run-a");
    expect((await standing(db)).status).toBe("draining");
    await finish("run-b");
    expect(await standing(db)).toEqual({
      status: "active",
      audits: [
        { action: "runner.draining", userId: null },
        { action: "runner.active", userId: null },
      ],
    });
  });

  test("an out-of-memory result from a runner with no other work leaves it active", async () => {
    const db = store();
    await seedRunner(db, "box");
    await seedWork(db, "run-a", "box");
    const { submit, finish } = harness(db);
    await submit("run-a", outOfMemory);
    await finish("run-a");
    expect(await standing(db)).toEqual({ status: "active", audits: [] });
  });

  test("results without an out-of-memory stop never change the runner", async () => {
    const db = store();
    await seedRunner(db, "box");
    await seedWork(db, "run-a", "box");
    await seedWork(db, "run-b", "box");
    const { submit } = harness(db);
    await submit("run-a");
    await submit("run-b", { failureReason: "worker_stalled" });
    expect(await standing(db)).toEqual({ status: "active", audits: [] });
  });

  for (const status of ["draining", "paused"] as const)
    test(`a runner an admin set ${status} stays ${status} after its work ends`, async () => {
      const db = store();
      await seedRunner(db, "box");
      await seedWork(db, "run-a", "box");
      await seedWork(db, "run-b", "box");
      await db.run((q) =>
        updateRunnerStatusSteps(q, {
          runnerId: "box",
          workspaceId: "acme",
          userId: "owner",
          status,
          now: 500,
        }),
      );
      const { submit, finish } = harness(db);
      await submit("run-a", outOfMemory);
      await finish("run-a");
      await finish("run-b");
      expect(await standing(db)).toEqual({
        status,
        audits: [{ action: `runner.${status}`, userId: "owner" }],
      });
    });
});
