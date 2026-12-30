import { JOB_KIND, WAIT_QUESTION, WAIT_REASONS, type WorkItemState } from "../core";
import {
  type Db,
  type Q,
  type WaitRecord,
  type WorkItemRecord,
  clearWaitSteps,
  driveItemSteps,
  dueWaitsSteps,
  emitJobReady,
  enqueueJobOnceSteps,
  failWorkItemSteps,
  reminderTargetSteps,
  enqueueWorkspaceWebhookSteps,
  getJobSteps,
  getWorkItemSteps,
  listWaitsSteps,
  openQuestionRowSteps,
  questionRowByIdSteps,
  runPendingJobNowSteps,
  sharedWaitQuestionSteps,
  updateWaitSteps,
} from "../db";
import { journalCaught } from "../journal";
import { askSteps, postNoteSteps } from "../loop";
import { SCHEDULER_TICK_MS } from "../scheduler";
import { itemDriversSteps } from "./drivers";
import type { ItemDriver } from "./http-contracts";

function* askDeadlineSteps(q: Q, item: WorkItemRecord, wait: WaitRecord, now: number) {
  const rule = WAIT_REASONS[wait.reason];
  const shared = rule.shared ? yield* sharedWaitQuestionSteps(q, wait) : null;
  if (shared) {
    yield* updateWaitSteps(q, wait, { questionId: shared });
    return;
  }
  if (yield* openQuestionRowSteps(q, item.sessionId)) return;
  const scope = rule.shared
    ? " Your answer applies to all your work waiting for this reason in this repository."
    : "";
  const { question } = yield* askSteps(
    q,
    {
      itemId: item.id,
      sessionId: item.sessionId,
      version: item.version,
      runId: item.currentRunId,
      workspace: true,
    },
    "clarification",
    `${wait.line}.${scope} ${rule.question}`,
    { now, reason: WAIT_QUESTION + wait.reason, options: rule.answers },
  );
  yield* updateWaitSteps(q, wait, { questionId: question.id });
}

function* remindSteps(q: Q, item: WorkItemRecord, wait: WaitRecord, now: number) {
  const { questionId, since } = wait;
  const target = yield* reminderTargetSteps(q, item, questionId, since);
  if (!target) {
    if (questionId) yield* updateWaitSteps(q, wait, { questionId: null });
    yield* clearWaitSteps(q, item.id, wait.reason, now);
    return;
  }
  const text = questionId ? "Review the commit" : "Decide whether to start this work";
  yield* postNoteSteps(
    q,
    item.sessionId,
    item,
    `This has been waiting for your decision for a day. [${text}](${target})`,
    `needs-input-reminder:${item.id}:${questionId ?? since}`,
    now,
  );
  yield* enqueueWorkspaceWebhookSteps(q, {
    type: "needs_input.reminder",
    itemId: item.id,
    questionId,
    since,
    now,
  });
  yield* updateWaitSteps(q, wait, { deadlineAt: null, atDeadline: null });
}

function* checkItemSteps(q: Q, driver: ItemDriver, now: number, pickup: boolean) {
  const item = yield* getWorkItemSteps(q, driver.itemId, true);
  if (!item || item.state !== driver.state || item.cancelRequested) return false;
  const waits = yield* listWaitsSteps(q, [item.id]);
  let drive =
    driver.driver === "none" &&
    !waits.some((w) => w.reason !== "item_clock" && w.reason !== "queue_clock");
  const failure = waits.find(
    (wait) => wait.atDeadline === "fail" && wait.deadlineAt !== null && wait.deadlineAt <= now,
  );
  if (failure) {
    yield* failWorkItemSteps(q, item, failure.reason, failure.line, now);
    return false;
  }
  let retry = false;
  for (const wait of waits) {
    if (wait.lookAt !== null && wait.lookAt <= now && pickup) {
      yield* updateWaitSteps(q, wait, { lookAt: now + WAIT_REASONS[wait.reason].lookAfter });
      drive = true;
    }
    if (wait.deadlineAt === null || wait.deadlineAt > now) continue;
    if (wait.reason === "start_request" || wait.reason === "head_approval") {
      yield* remindSteps(q, item, wait, now);
      continue;
    }
    if (wait.questionId) {
      const current = yield* questionRowByIdSteps(q, wait.questionId);
      if (current?.status === "open" && current.cancelledAt === null) continue;
      yield* updateWaitSteps(q, wait, { questionId: null });
    }
    if (wait.atDeadline === "ask") yield* askDeadlineSteps(q, item, wait, now);
    if (wait.atDeadline === "retry") {
      yield* clearWaitSteps(q, item.id, wait.reason, now);
      retry = true;
      drive = true;
    }
  }
  if (retry && driver.jobId !== null) {
    const job = yield* getJobSteps(q, driver.jobId);
    if (job?.status === "pending" && (job.payload as { itemId?: string }).itemId === item.id) {
      yield* runPendingJobNowSteps(q, job.id, now);
      return true;
    }
  }
  if (!drive || !pickup) return false;
  const result = yield* driveItemSteps(q, item.id, now);
  if (result === "schedule") {
    const { id } = yield* enqueueJobOnceSteps(q, {
      queue: JOB_KIND.schedulerTick,
      jobKey: JOB_KIND.schedulerTick,
      recurringEveryMs: SCHEDULER_TICK_MS,
      now,
    });
    yield* runPendingJobNowSteps(q, id, now);
  }
  return result !== null;
}

export async function sweepLiveness(
  store: Db,
  now: number,
  options: { pickup?: readonly WorkItemState[]; codeHostMissing?: boolean } = {},
) {
  const report = await store.run((q) => itemDriversSteps(q, now, options));
  const due = await store.run((q) => dueWaitsSteps(q, now));
  const ids = new Set(
    due
      .filter(
        (row) =>
          (row.deadlineAt !== null && row.deadlineAt <= now) ||
          options.pickup?.includes(row.itemState),
      )
      .map((row) => row.itemId),
  );
  for (const driver of report.items) {
    const pickup = options.pickup?.includes(driver.state) ?? false;
    if (!ids.has(driver.itemId) && !(pickup && driver.driver === "none")) continue;
    try {
      if (await store.transaction((q) => checkItemSteps(q, driver, now, pickup)))
        emitJobReady(store);
    } catch (error) {
      journalCaught(error, "liveness.checkItem", driver.itemId);
    }
  }
  return report;
}
