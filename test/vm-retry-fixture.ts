import { OUT_OF_MEMORY_REASON, RETRY_NEW_VM } from "../src/core";
import {
  applyWorkItemEventSteps,
  beginImplementRun,
  getWorkItem,
  latestItemIssueVmSteps,
  saveIssueVmSpendSettingsSteps,
  setIssueVmRunnerSteps,
  type Db,
} from "../src/db";
import {
  createFakeIssueVmDriver,
  createIssueVmSweep,
  issueVmPlacementSteps,
  markIssueVmAwakeSteps,
  recordIssueVmSteps,
} from "../src/issue-vm";
import { askSteps } from "../src/loop/operations";
import { questionEffects } from "../src/loop/question-effects";
import { runnerWaitQuestionSteps } from "../src/loop/closeout-runner-wait";
import { vmRetryQuestionSteps } from "../src/loop/vm-retry";
import { seedWork } from "./runner-rows";
import { workspaceWithRunners, REPOSITORY, NOW } from "./runner-slot-fixture";
import { answerOpenSteps } from "./questions";

export async function vmRetry(db: Db, legacy = false, closeout = false) {
  const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
  const runnerId = await pair("Old");
  const itemId = "oom";
  const sessionId = "session-oom";
  await queue(itemId);
  const checkpoint = legacy ? undefined : { phase: "running" as const, wipCommit: "a".repeat(40) };
  const { run } = await beginImplementRun(db, itemId, NOW, checkpoint);
  const runId = run.id;
  const request = { itemId, workspaceId: workspace.id, memberUserId: userId };
  await seedWork(db, runId, runnerId, { workspaceId: workspace.id, leaseUntil: NOW, endedAt: NOW });
  const now = NOW + 1;
  const question = await db.transaction(function* (q) {
    const id = yield* recordIssueVmSteps(q, {
      ...request,
      now: NOW,
      provider: "boat",
      spec: { vcpus: 2, memoryGb: 4, diskGb: null, packages: [] },
    });
    yield* setIssueVmRunnerSteps(q, { id, runnerId });
    yield* markIssueVmAwakeSteps(q, { id, generation: 0, now: NOW });
    if (closeout) {
      yield* applyWorkItemEventSteps(q, itemId, "turn_ended", { now });
      const { body, options } = yield* runnerWaitQuestionSteps(q, itemId, 30, now + 120_000);
      return (yield* askSteps(q, { itemId, sessionId, runId }, "runner-wait", body, {
        options,
        now,
      })).question;
    }
    const { body, options } = yield* vmRetryQuestionSteps(q, itemId);
    if (legacy) options[1] = "Retry on another runner";
    return (yield* askSteps(q, { itemId, sessionId, runId }, "runner-wait", body, {
      options,
      reason: OUT_OF_MEMORY_REASON,
      now,
    })).question;
  });
  const answer = (body = legacy ? "Retry on another runner" : RETRY_NEW_VM) =>
    db.transaction((q) =>
      answerOpenSteps(
        q,
        { sessionId, deliveryId: "delivery", answeredBy: userId, body, now },
        questionEffects(db, { now }),
      ),
    );
  const limit = (monthlyLimitUsd: number) =>
    db.transaction((q) =>
      saveIssueVmSpendSettingsSteps(q, {
        workspaceId: workspace.id,
        changes: { monthlyLimitUsd },
        defaultLimitUsd: 50,
        updatedBy: userId,
        now,
      }),
    );
  const driver = createFakeIssueVmDriver();
  const sweep = () => createIssueVmSweep(db, { drivers: { boat: driver }, now: () => now + 1 })();
  const place = (memory_gb = 4) =>
    db.transaction((q) =>
      issueVmPlacementSteps(q, {
        ...request,
        providers: ["boat"],
        now: now + 2,
        repository: {
          kind: "repository",
          source: {
            name: REPOSITORY,
            read: () => ({
              providers: ["boat"],
              resources: { cpus: 2, memory_gb },
              packages: [],
            }),
          },
        },
      }),
    );
  const latest = () => db.run((q) => latestItemIssueVmSteps(q, itemId));
  const rows = () => db.run((q) => q.all(q.orm.select().from(q.t.issueVm)));
  return {
    answer,
    place,
    latest,
    rows,
    question,
    runId,
    limit,
    sweep,
    item: () => getWorkItem(db, itemId),
  };
}
