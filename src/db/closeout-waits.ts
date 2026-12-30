import { CLOSEOUT_WAITS, JOB_KIND, type CloseoutWaitReason } from "../core";
import type { Q } from "./db";
import { excludeCloseoutWaitSteps, getWorkItemSteps } from "./items";
import { parkLeasedJobSteps, type Job } from "./jobs";
import { clearWaitSteps, listWaitsSteps, recordWaitSteps, updateWaitSteps } from "./wait-record";

export type CloseoutWait = {
  reason: CloseoutWaitReason;
  line?: string;
  deadlineAt?: number;
  lookAt?: number;
  detail?: Record<string, unknown>;
};

export function* closeoutWaitSteps(
  q: Q,
  itemId: string,
  wait: CloseoutWait | null,
  now: number,
  stage?: "owned" | "finished" | "check" | "task",
) {
  const item = yield* getWorkItemSteps(q, itemId, true);
  if (!item || item.cancelRequested || !["verifying", "merge_queue"].includes(item.state)) return;
  const records = yield* listWaitsSteps(q, [itemId]);
  if (
    wait?.reason === "verification_owner" &&
    records.some((row) => row.reason === "task_runner" || row.reason === "check_hold")
  )
    return;
  for (const row of records) {
    if (
      !Object.hasOwn(CLOSEOUT_WAITS, row.reason) ||
      row.reason === wait?.reason ||
      (stage === "check" && row.reason !== "check_hold") ||
      (stage === "task" && row.reason !== "task_runner") ||
      ((stage === "owned" || stage === "finished") && row.reason === "check_hold") ||
      (stage === "owned" &&
        !row.detail.reviewer &&
        row.reason !== "verification_owner" &&
        row.reason !== "github_missing")
    )
      continue;
    yield* clearWaitSteps(q, itemId, row.reason, now);
    yield* excludeCloseoutWaitSteps(q, item, row.since, now);
  }
  if (!wait) return;
  const row = yield* recordWaitSteps(q, { ...wait, itemId }, now);
  if (
    wait.reason === "quota_cooldown" &&
    wait.deadlineAt !== undefined &&
    row.deadlineAt !== wait.deadlineAt
  ) {
    yield* updateWaitSteps(q, row, { deadlineAt: wait.deadlineAt });
    row.deadlineAt = wait.deadlineAt;
  }
  if (wait.lookAt !== undefined && row.lookAt !== wait.lookAt)
    yield* updateWaitSteps(q, row, { lookAt: wait.lookAt });
  return row;
}

export function* parkVerificationSteps(
  q: Q,
  job: Job,
  now: number,
  runAt: number,
  wait: CloseoutWait | null,
  payload = job.payload,
) {
  const { itemId } = job.payload as { itemId?: string };
  if (job.queue !== JOB_KIND.reverify || !itemId) return false;
  const item = yield* getWorkItemSteps(q, itemId, true);
  if (!item || item.cancelRequested || !["verifying", "merge_queue"].includes(item.state))
    return false;
  const parked = yield* parkLeasedJobSteps(q, job, {
    runAt,
    payload,
    attempts: job.attempts - 1,
    now,
  });
  if (parked && wait) yield* closeoutWaitSteps(q, itemId, { ...wait, lookAt: runAt }, now);
  return parked;
}
