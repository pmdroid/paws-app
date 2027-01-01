import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  askWorkSteps,
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  claimNextJob,
  consumeWorkspaceBootstrap,
  dropWorkResultsSteps,
  enqueueJob,
  executionSteps,
  extendRunnerWorkLeaseSteps,
  getJob,
  insertQueuedItem,
  parkLeasedJobSteps,
  putWorkspaceUser,
  recordItemCandidate,
  recordLinearInstallation,
  settleExecutionSteps,
  shiftRunnerLeasesForDowntimeSteps,
  wakePausedTurnsSteps,
  workExecutionSteps,
  type Db,
} from "../src/db";
import { behindTurn } from "../src/loop/followed-turn";
import { createRunnerControl } from "../src/runner-control";
import { RUNNER_LEASE_GRACE_MS, type RunnerCommand } from "../src/runner-protocol";
import { createRunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { seed } from "./pglite-fixtures";
import { serverPostgres } from "./pglite";
import { blocked, postgres, settled, stopAfter } from "./postgres-races";
import { repositoryBinding } from "./repository-binding";

const MINUTE = 60_000;
const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };

async function open() {
  const clock = { at: Date.now() };
  const now = () => clock.at;
  const { store: db, close } = await serverPostgres(postgres!, 6);
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now())),
    now: now(),
  });
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: workspace.id, repository: repository.id, teamId: "team" }),
  );
  const control = createRunnerControl({ store: db, disconnect() {}, now });
  const admin = {
    ...{ workspaceId: workspace.id, userId, role: "admin" as const },
    ...{ authenticatedAt: now(), teamIds: [] },
  };
  const { token } = await control.createEnrollment(admin, { name: "Runner" });
  const { runnerId } = await control.enroll({ name: "Runner", token });
  await seed(db, (q) =>
    q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
  );
  const item = await insertQueuedItem(db, { id: "item", now: now(), sessionKey: "session" });
  const { run } = await beginImplementRun(db, item.id, now());
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "app",
    appUserId: "app-user",
    sessionId: "session",
    teamId: "team",
    observedAtMs: now(),
  });
  await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "owner" });
  await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
  await recordItemCandidate(db, { itemId: item.id, sha: OLD, branch: "b", recordedAt: now() });
  const workOn = (store: Db) => createRunnerWork({ store, eventKey: Buffer.alloc(32, 7), now });
  const turn = (generation: number): Extract<RunnerCommand, { type: "run" }> => ({
    ...{ type: "run", id: workspaceId(), runnerId, workspaceId: workspace.id },
    ...{ issuedAt: now(), expiresAt: now() + 5 * MINUTE },
    ...{ runId: run.id, itemId: item.id, generation, repository },
    ...{ profile: { agent: "codex", model: "scripted" }, prompt: "Fixture" },
  });
  return { db, close, clock, now, runnerId, itemId: item.id, runId: run.id, workOn, turn };
}

const world = (body: (at: Awaited<ReturnType<typeof open>>) => Promise<void>) => async () => {
  const at = await open();
  try {
    await body(at);
  } finally {
    await at.close();
  }
};

const check = (itemId: string) => ({
  ...{ itemId, purpose: "check" as const, base: NEW, head: OLD, policyDigest: "3".repeat(64) },
  ...{ key: `check:${itemId}:unit`, input: {}, allowedBy: null, limitMs: MINUTE },
});

describe.skipIf(!postgres)("two that work on the same issue at once", () => {
  test(
    "a runner that reports while its turn is sent again doesn't lock the other one out",
    world(async ({ db, clock, runnerId, runId, workOn, turn }) => {
      const beat = (store: Db) =>
        workOn(store).heartbeat(runnerId, {}, undefined, undefined, [{ runId, generation: 1 }]);
      const first = turn(1);
      await workOn(db).assign(first);
      await workOn(db).acknowledge(runnerId, first.id);
      await beat(db);
      clock.at += MINUTE + 1 + RUNNER_LEASE_GRACE_MS;
      const slow = stopAfter(db, (text) => /from "execution" .* for update/.test(text));
      const report = settled(beat(slow.db));
      await slow.seen;
      const again = settled(workOn(db).assign(turn(2)));
      expect(await blocked(db, again)).toBe(true);
      slow.go();
      expect(await report).toHaveProperty("value");
      /* Why: The report ended the old turn, and the next one waits until the runner says that it is gone. */
      expect(await again).toMatchObject({ error: { name: "RunnerTeardownPending" } });
    }),
  );

  test(
    "a lease that the runner renews during the credit for an outage keeps the new time",
    world(async ({ db, now, runId, workOn, turn }) => {
      const at = now();
      await workOn(db).assign(turn(1));
      await seed(db, (q) => q.orm.update(q.t.runnerWork).set({ leaseUntil: at - 200_000 }));
      await seed(db, (q) => q.orm.delete(q.t.instance));
      const instance = (id: string, startedAt: number, heartbeatAt: number) => ({
        ...{ id, role: "all" as const, host: "h", startedAt, heartbeatAt },
      });
      await seed(db, (q) =>
        q.orm
          .insert(q.t.instance)
          .values([
            instance("old", at - 15 * MINUTE, at - 4 * MINUTE),
            instance("new", at - 30_000, at),
          ]),
      );
      const slow = stopAfter(db, (text) => /^select .*"runner_command"/.test(text));
      const credit = slow.db.transaction((q) => shiftRunnerLeasesForDowntimeSteps(q, at));
      await slow.seen;
      await db.run((q) => extendRunnerWorkLeaseSteps(q, runId, at + MINUTE));
      slow.go();
      await credit;
      const row = await db.run((q) => q.one(q.orm.select().from(q.t.runnerWork)));
      expect(row!.leaseUntil).toBeGreaterThanOrEqual(at + MINUTE);
    }),
  );

  test(
    "an answer that comes while the check starts over isn't read again",
    world(async ({ db, now, itemId }) => {
      const ask = () => db.transaction((q) => askWorkSteps(q, check(itemId), now()));
      const id = await ask();
      const slow = stopAfter(db, (text) => /^select .*starts_with/.test(text));
      const startOver = slow.db.transaction((q) =>
        dropWorkResultsSteps(q, itemId, "check:", "This check starts over.", now()),
      );
      await slow.seen;
      await db.transaction((q) => settleExecutionSteps(q, id, { ok: true }, now()));
      slow.go();
      await startOver;
      expect((await db.run((q) => workExecutionSteps(q, id)))!.dropped).toBe(true);
      const row = await db.run((q) => executionSteps(q, id));
      expect(row).toMatchObject({ state: "done", reason: "This check starts over." });
      expect(await ask()).not.toBe(id);
    }),
  );

  test(
    "a check of the old commit that is asked while a new commit comes ends with it",
    world(async ({ db, now, itemId }) => {
      const slow = stopAfter(db, (text) => text.startsWith('insert into "work_execution"'));
      const asking = slow.db.transaction((q) => askWorkSteps(q, check(itemId), now()));
      await slow.seen;
      const commit = recordItemCandidate(db, { itemId, sha: NEW, branch: "b", recordedAt: now() });
      expect(await blocked(db, commit)).toBe(true);
      slow.go();
      const id = await asking;
      await commit;
      expect((await db.run((q) => executionSteps(q, id)))!.state).toBe("cancelled");
    }),
  );

  test(
    "new work waits for the job that follows the last turn, also when its control plane died",
    world(async ({ db, now, itemId }) => {
      const at = now();
      const resume = (more: object, runAt = at) =>
        enqueueJob(db, {
          ...{ queue: JOB_KIND.resume, payload: { itemId, ...more }, now: at, runAt },
        });
      const claim = (time: number) =>
        claimNextJob(db, { queues: [JOB_KIND.resume], leaseMs: 1_000, now: time });
      const follower = await resume({ follows: { execution: "turn", kept: {} } });
      expect((await claim(at))!.id).toBe(follower);
      await resume({}, at - 1);
      expect(await claim(at + 500)).toBeNull();
      const next = (await claim(at + 2_000))!;
      expect(next.id).not.toBe(follower);
      expect(await behindTurn(db, next, at + 2_000)).toBe(true);
    }),
  );

  test(
    "a wake-up in the millisecond in which the job began brings it back at once",
    world(async ({ db, now, itemId, runId }) => {
      const at = now();
      const payload = { itemId, follows: { run: runId } };
      await enqueueJob(db, { queue: JOB_KIND.resume, payload, now: at });
      const job = (await claimNextJob(db, { now: at, queues: [JOB_KIND.resume] }))!;
      await db.transaction((q) => wakePausedTurnsSteps(q, at, itemId));
      const later = { runAt: at + 60 * MINUTE, payload, attempts: 0, renew: true as const };
      await db.transaction((q) => parkLeasedJobSteps(q, job, later));
      expect((await getJob(db, job.id))!.runAt).toBeLessThanOrEqual(at + 1);
    }),
  );
});
