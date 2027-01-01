import type { WorkItemState } from "../core";
import {
  applyWorkItemEventSteps,
  cancelAcceptedWorkJobsSteps,
  closeoutPolicyDigestsSteps,
  emitJobReady,
  getRunSteps,
  getWorkItemSteps,
  hasCiRerunSteps,
  latestMergeJobCloseoutSteps,
  leaveMergeQueueSteps,
  markRunSteps,
  pendingRestartHandoffSteps,
  queueMergeSteps,
  saveCheckpointSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";

const ACCEPTS_FROM: ReadonlySet<WorkItemState> = new Set([
  "queued",
  "running",
  "paused",
  "recovering",
  "awaiting_input",
  "verifying",
]);

const NEW_INPUT = new Set([
  "answer",
  "follow_up",
  "ci",
  "review",
  "conflict",
  "findings",
  "visual-review",
]);

export function acceptedResumeNeedsTurn(input: {
  acceptedHead: string | null;
  pullHead: string | null;
  reason: string | null;
  handoff?: string | null;
}): boolean {
  if (input.acceptedHead === null || input.pullHead !== input.acceptedHead) return true;
  return Boolean(input.handoff?.trim()) || (input.reason !== null && NEW_INPUT.has(input.reason));
}

type MergeInput = {
  now: number;
  exceptJobId?: number | undefined;
  ciRerun?: { head: string; runId: string; turnVersion: number };
};

export function* mergeAcceptedWorkSteps(q: Q, itemId: string, input: MergeInput): Steps<boolean> {
  const item = yield* getWorkItemSteps(q, itemId);
  if (!item || item.cancelRequested || item.acceptedHead === null) return false;
  if (item.delivery === "local_branch" || !ACCEPTS_FROM.has(item.state)) return false;
  const head = item.acceptedHead;
  if (input.ciRerun) {
    const rerun = input.ciRerun;
    if (
      item.state !== "running" ||
      item.currentRunId !== rerun.runId ||
      item.version !== rerun.turnVersion ||
      head !== rerun.head ||
      !(yield* hasCiRerunSteps(q, itemId, head, "agent", rerun.turnVersion))
    )
      return false;
  }
  const verdict = yield* closeoutPolicyDigestsSteps(q, itemId, head);
  if (verdict !== null && verdict.decision !== "accepted") return false;
  yield* cancelAcceptedWorkJobsSteps(q, itemId, input.now, input.exceptJobId);
  if (item.currentRunId !== null) {
    const run = yield* getRunSteps(q, item.currentRunId);
    if (run?.status === "active" || run?.status === "provisioning")
      yield* markRunSteps(q, run.id, "ended", input.now);
  }
  yield* applyWorkItemEventSteps(q, itemId, "closeout_accepted", { now: input.now });
  yield* saveCheckpointSteps(q, itemId, {
    ...item.checkpoint,
    phase: "merge_queue",
    wipCommit: head,
  });
  yield* leaveMergeQueueSteps(q, itemId);
  const queued = (yield* getWorkItemSteps(q, itemId))!;
  const { summary, result } = yield* latestMergeJobCloseoutSteps(q, itemId);
  yield* queueMergeSteps(q, {
    itemId,
    jobKey: `merge:${itemId}:${head}:accepted:${queued.version}`,
    payload: { summary: summary ?? "Closeout accepted.", head, ...(result ? { result } : {}) },
    now: input.now,
  });
  return true;
}

export async function mergeAcceptedWork(
  store: Db,
  itemId: string,
  input: MergeInput,
): Promise<boolean> {
  const merged = await store.transaction((q) => mergeAcceptedWorkSteps(q, itemId, input));
  if (merged) emitJobReady(store);
  return merged;
}

export async function settleRejectedPush(
  store: Db,
  itemId: string,
  input: { remoteHead: string | null; containsAccepted: boolean; now: number },
): Promise<boolean> {
  const accepted = (await store.run((q) => getWorkItemSteps(q, itemId)))?.acceptedHead ?? null;
  if (accepted === null || (input.remoteHead !== accepted && !input.containsAccepted)) return false;
  if ((await store.run((q) => pendingRestartHandoffSteps(q, itemId))).handoff) return false;
  return await mergeAcceptedWork(store, itemId, { now: input.now });
}
