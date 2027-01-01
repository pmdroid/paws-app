import { eq } from "drizzle-orm";
import { seed } from "../pglite-fixtures";
import {
  applyWorkItemEvent,
  listAgentBindings,
  prioritySlotsReserved,
  bindAgentAccount,
  enqueueJob,
  getJob,
  insertRun,
  slotWaitRunners,
  updateRunnerStatus,
  runnerSlotFree,
  type RunnerCapacityWaitState,
} from "../../src/db";
import { capacityWaitReadySteps, createRunnerPlacement } from "../../src/runner-placement";
import { JOB_KIND, type RunnerAccountLimit } from "../../src/core";
import { workspaceWithRunners, NOW } from "../runner-slot-fixture";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/db/runner-capacity.ts",
    "src/runner-placement/fit.ts",
    "src/scheduler/scheduler.ts",
  ],
  summary: "Placed work can retry when a paused runner resumes or when its account wait clears.",
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const { pair, queue, workspace, pass, userId } = await workspaceWithRunners(db);
    const previous = await pair("previous");
    const full = await pair("full");
    const newly = await pair("newly");
    await queue("busy");
    await applyWorkItemEvent(db, "busy", "dispatched");
    const busy = await insertRun(db, { itemId: "busy", now: NOW, status: "active" });
    await queue("parked");
    await applyWorkItemEvent(db, "parked", "dispatched");
    const run = await insertRun(db, { itemId: "parked", now: NOW, status: "active" });
    await seed(
      db,
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ currentRunId: run.id })
          .where(eq(q.t.workItem.id, "parked")),
      (q) =>
        q.orm.insert(q.t.runnerWork).values({
          runId: busy.id,
          runnerId: full,
          workspaceId: workspace.id,
          generation: 1,
          runnerFence: 0,
          commandId: "busy",
          leaseUntil: NOW + 3600000,
        }),
      (q) =>
        q.orm.insert(q.t.runnerWork).values({
          runId: run.id,
          runnerId: previous,
          workspaceId: workspace.id,
          generation: 1,
          runnerFence: 0,
          commandId: "old",
          leaseUntil: NOW - 1,
          endedAt: NOW - 1,
          teardownConfirmedAt: NOW - 1,
        }),
      (q) => q.orm.update(q.t.runner).set({ status: "paused" }).where(eq(q.t.runner.id, previous)),
      (q) => q.orm.update(q.t.runner).set({ status: "paused" }).where(eq(q.t.runner.id, newly)),
    );
    const jobId = await enqueueJob(db, {
      queue: JOB_KIND.resume,
      payload: {
        itemId: "parked",
        capacityWait: { since: NOW, attempt: 1, runnerIds: [full], online: [full] },
      },
      now: NOW + 60000,
    });
    const wait = async () =>
      ((await getJob(db, jobId))!.payload as { capacityWait: RunnerCapacityWaitState })
        .capacityWait;
    proof.expect(
      "placed work initially has no free retry runner",
      !(await runnerSlotFree(
        db,
        await slotWaitRunners(db, run.id, await wait(), NOW),
        NOW,
        run.id,
      )),
    );
    await updateRunnerStatus(db, {
      runnerId: newly,
      workspaceId: workspace.id,
      userId,
      status: "active",
      now: NOW + 1,
    });
    proof.expect(
      "a resumed runner wakes the parked job",
      (await getJob(db, jobId))!.runAt === NOW + 1,
    );
    proof.expect(
      "the placed-run retry filter now includes free capacity",
      await runnerSlotFree(
        db,
        await slotWaitRunners(db, run.id, await wait(), NOW + 1),
        NOW + 1,
        run.id,
      ),
    );
    const offered = await createRunnerPlacement({
      store: db,
      now: () => NOW + 1,
    }).candidates({
      itemId: "parked",
      role: "implementer",
      purpose: "work",
      profile: { agent: "claude" },
      previousRunnerId: previous,
    });
    proof.expect(
      "placement offers the newly eligible runner",
      offered.some((r) => r.id === newly),
    );

    await applyWorkItemEvent(db, "parked", "lease_expired");
    await seed(db, (q) =>
      q.orm.update(q.t.run).set({ status: "lost" }).where(eq(q.t.run.id, run.id)),
    );
    const bindings = await listAgentBindings(db, workspace.id);
    const binding = bindings.find((row) => row.runnerId === previous)!;
    const account = (enabled: number) =>
      seed(db, (q) =>
        q.orm
          .update(q.t.agentAccount)
          .set({ concurrency: 1, enabled })
          .where(eq(q.t.agentAccount.id, binding.accountId)),
      );
    await account(1);
    const limit: RunnerAccountLimit = {
      runnerId: previous,
      agent: "claude",
      model: null,
      role: "implementer",
      purpose: "work",
      catalog: true,
    };
    const capacityWait = { ...(await wait()), runnerIds: [previous], accountLimits: [limit] };
    const backoff = NOW + 60_000;
    await seed(
      db,
      (q) => q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, previous)),
      (q) =>
        q.orm
          .update(q.t.job)
          .set({ runAt: backoff, payload: { itemId: "parked", capacityWait } })
          .where(eq(q.t.job.id, jobId)),
      (q) =>
        q.orm.insert(q.t.runnerCommandAccount).values({
          commandId: "occupant",
          workspaceId: workspace.id,
          runnerId: full,
          agent: "claude",
          accountId: binding.accountId,
          bindingId: binding.id,
          named: 1,
          recordedAt: NOW,
        }),
      (q) =>
        q.orm.insert(q.t.runnerHelper).values({
          id: "occupant",
          workspaceId: workspace.id,
          runnerId: full,
          runnerFence: 0,
          sessionGeneration: 0,
          purpose: "probe_distill",
          envelope: {},
          expiresAt: NOW + 900_000,
        }),
    );
    const ready = (runnerIds = capacityWait.runnerIds) =>
      db.run((q) => capacityWaitReadySteps(q, run.id, { ...capacityWait, runnerIds }, NOW));
    proof.expect("a free runner slot does not clear a busy account wait", !(await ready()));
    await pass();
    proof.expect(
      "the scheduler leaves the resume on backoff",
      (await getJob(db, jobId))!.runAt === backoff,
    );
    proof.expect(
      "the scheduler leaves the slot unreserved",
      (await prioritySlotsReserved(db, previous, "", NOW)) === 0,
    );
    proof.expect("a free runner in a mixed wait clears the wait", await ready([previous, newly]));
    await account(0);
    proof.expect("disabling a busy account clears the wait", await ready());
    await account(1);
    // Why: A new runner also gets the accounts that its owner's other runners have.
    const shared = new Set(
      bindings.filter((row) => row.runnerId !== newly).map((row) => row.accountId),
    );
    await bindAgentAccount(db, {
      userId,
      workspaceId: workspace.id,
      runnerId: previous,
      accountId: bindings.find((row) => row.runnerId === newly && !shared.has(row.accountId))!
        .accountId,
      now: NOW,
    });
    proof.expect("another ready binding clears the wait", await ready());
    await pass();
    proof.expect(
      "the scheduler wakes the resume when another binding is ready",
      (await getJob(db, jobId))!.runAt === NOW,
    );
  },
} satisfies Proof;
