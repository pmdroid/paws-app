import {
  MERGE_WAITS,
  CLOSEOUT_WAITS,
  JOB_KIND,
  WAIT_INTERVAL,
  WAIT_QUESTION,
  WAIT_REASONS,
  type WorkItemState,
} from "../core";
import {
  type Db,
  type JobLoop,
  type Q,
  type WaitRecord,
  type WorkItemRecord,
  clearWaitSteps,
  clearUsageWaitSteps,
  waitingForRetry,
  closeoutWaitSteps,
  driveItemSteps,
  dueWaitsSteps,
  emitJobReady,
  enqueueJobOnce,
  enqueueJobOnceSteps,
  failWorkItemSteps,
  reminderTargetSteps,
  enqueueWorkspaceWebhookSteps,
  getJobSteps,
  getWorkItemSteps,
  itemWorkRunSteps,
  listWaitsSteps,
  openQuestionRowSteps,
  questionRowByIdSteps,
  runPendingJobNowSteps,
  sharedWaitQuestionSteps,
  startedWithoutRunSteps,
  updateWaitSteps,
} from "../db";
import { journalCaught } from "../journal";
import {
  askSteps,
  askMergeDeadlineSteps,
  postNoteSteps,
  checkQuietCloseout,
  type CloseoutMonitor,
  runnerWaitQuestionSteps,
  pendingVisualReviewSteps,
  cancelVisualReviewQuestionSteps,
} from "../loop";
import { SCHEDULER_TICK_MS } from "../scheduler";
import { itemDriversSteps } from "./drivers";
import type { ItemDriver } from "./http-contracts";

function* askDeadlineSteps(q: Q, item: WorkItemRecord, wait: WaitRecord, now: number) {
  if (item.state === "merge_queue" && Object.hasOwn(MERGE_WAITS, wait.reason))
    return yield* askMergeDeadlineSteps(q, item, wait, now);
  const rule = WAIT_REASONS[wait.reason];
  const shared = rule.shared ? yield* sharedWaitQuestionSteps(q, wait) : null;
  if (shared) {
    yield* updateWaitSteps(q, wait, { questionId: shared });
    return;
  }
  const visual = item.state === "verifying" ? yield* pendingVisualReviewSteps(q, item) : null;
  if (visual) yield* cancelVisualReviewQuestionSteps(q, visual.question.id, "cancelled", now);
  if (yield* openQuestionRowSteps(q, item.sessionId)) return;
  const runId = yield* itemWorkRunSteps(q, item);
  if (wait.reason === "task_runner" && runId) {
    const { version, body, options } = yield* runnerWaitQuestionSteps(
      q,
      item.id,
      Math.round(Number(wait.detail.durationMs) / 60_000),
      now,
    );
    yield* askSteps(
      q,
      { itemId: item.id, runId, sessionId: item.sessionId, version },
      "runner-wait",
      body,
      { options, context: wait.line, now },
    );
    return;
  }
  const scope = rule.shared
    ? " Your answer applies to all your work waiting for this reason in this repository."
    : "";
  const { question } = yield* askSteps(
    q,
    {
      itemId: item.id,
      sessionId: item.sessionId,
      version: item.version,
      runId,
      workspace: true,
    },
    "clarification",
    `${wait.line.replace(/\.$/, "")}.${scope} ${rule.question}`,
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
  if (waitingForRetry(waits, yield* itemWorkRunSteps(q, item), now)) return false;
  let drive =
    (driver.driver === "none" || (driver.driver === "question" && item.state === "verifying")) &&
    !waits.some((w) => w.detail.pausedAt === undefined && w.reason !== "item_clock");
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
    if (wait.reason === "ci" || wait.reason === "github_queue") {
      retry = true;
      drive = true;
      continue;
    }
    if (wait.questionId) {
      const current = yield* questionRowByIdSteps(q, wait.questionId);
      if (current?.status === "open" && current.cancelledAt === null) continue;
      yield* updateWaitSteps(q, wait, { questionId: null });
      wait.questionId = null;
    }
    if (wait.atDeadline === "ask") {
      if (
        wait.reason === "task_runner" &&
        driver.jobId !== null &&
        (yield* getJobSteps(q, driver.jobId))?.status === "running"
      )
        continue;
      yield* askDeadlineSteps(q, item, wait, now);
    }
    if (wait.atDeadline === "retry") {
      if (wait.reason === "quota_cooldown") yield* closeoutWaitSteps(q, item.id, null, now);
      else if (wait.reason === "usage_pause") yield* clearUsageWaitSteps(q, item, now);
      else yield* clearWaitSteps(q, item.id, wait.reason, now);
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
  return result;
}

export async function sweepLiveness(
  store: Db,
  now: number,
  options: {
    pickup?: readonly WorkItemState[];
    codeHostMissing?: boolean;
    closeout?: CloseoutMonitor;
  } = {},
) {
  const pickedUp: string[] = [];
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
    const unowned =
      driver.driver === "none" || (driver.driver === "question" && driver.state === "verifying");
    try {
      if (
        options.closeout &&
        driver.state === "verifying" &&
        driver.stateAgeMs >= 15 * 60_000 &&
        driver.waitReason !== "usage_pause" &&
        !(driver.waitReason && Object.hasOwn(CLOSEOUT_WAITS, driver.waitReason))
      )
        await checkQuietCloseout(store, driver.itemId, now, options.closeout);
      if (!ids.has(driver.itemId) && !(pickup && unowned)) continue;
      const action = await store.transaction((q) => checkItemSteps(q, driver, now, pickup));
      if (action === "requeued") pickedUp.push(driver.itemId);
      if (action) emitJobReady(store);
    } catch (error) {
      journalCaught(
        error,
        "liveness.checkItem",
        driver.itemId,
        undefined,
        options.closeout?.journal,
      );
    }
  }
  const withoutRun = await store.run(startedWithoutRunSteps);
  for (const { id, key } of withoutRun)
    journalCaught(
      new Error(`${key} has started and has no workflow run.`),
      "liveness.run",
      id,
      undefined,
      options.closeout?.journal,
    );
  return { ...report, pickedUp, withoutRun: withoutRun.map(({ key }) => key) };
}

export const LIVENESS_STATES = [
  "queued",
  "running",
  "recovering",
  "verifying",
  "merge_queue",
] as const;

export async function registerLiveness(
  jobs: JobLoop,
  requestExecution: () => void,
  options: { codeHostMissing?: boolean; closeout?: CloseoutMonitor } = {},
) {
  jobs.register(JOB_KIND.workLiveness, async () => {
    const result = await sweepLiveness(jobs.store, jobs.clock.now(), {
      ...options,
      pickup: LIVENESS_STATES,
    });
    if (result.pickedUp.length) requestExecution();
  });
  await enqueueJobOnce(jobs.store, {
    queue: JOB_KIND.workLiveness,
    jobKey: JOB_KIND.workLiveness,
    recurringEveryMs: WAIT_INTERVAL,
    now: jobs.clock.now(),
  });
}
