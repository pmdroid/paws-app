import {
  emitJobReady,
  endLostRunnerWorkSteps,
  enqueueJobOnceSteps,
  getRunSteps,
  getWorkItemSteps,
  insertRunnerResultSteps,
  jobStatusByKeySteps,
  releaseTestPermitSteps,
  runBundleSteps,
  runnerResultForCommandSteps,
  runnerResultMatchesSteps,
  runnerWorkAssignmentSteps,
  wakeRunWatches,
  type Db,
  type Job,
  type Q,
  type RunBundleRow,
  type Steps,
} from "../db";
import { BranchMovedError } from "../github";
import { journal } from "../journal";
import { RunnerResultSchema, type RunnerResult } from "../runner-protocol";

export const PUBLICATION_RECOVERY_JOB = "recover_publication";

export type PublishReceipt = (receipt: RunBundleRow, branch: string) => Promise<void>;

type LostWork = { id: string; runId: string; generation: number };

const jobKey = (work: { runId: string; generation: number }) =>
  `${PUBLICATION_RECOVERY_JOB}:${work.runId}:${work.generation}`;

export function* recoverLostPublicationSteps(q: Q, work: LostWork, at: number): Steps<boolean> {
  const address = { runId: work.runId, generation: work.generation };
  const receipt = yield* runBundleSteps(q, { ...address, kind: "candidate", sequence: 0 });
  if (receipt?.status !== "ready" || receipt.commandId !== work.id || !receipt.outcome)
    return false;
  yield* endLostRunnerWorkSteps(q, work.runId, work.generation, at);
  const payload = { receiptId: receipt.id };
  yield* enqueueJobOnceSteps(q, {
    queue: PUBLICATION_RECOVERY_JOB,
    jobKey: jobKey(work),
    payload,
    now: at,
  });
  return true;
}

function* currentBranchSteps(q: Q, receipt: RunBundleRow): Steps<string | null> {
  const item = yield* getWorkItemSteps(q, receipt.itemId);
  const run = yield* getRunSteps(q, receipt.runId);
  const work = yield* runnerWorkAssignmentSteps(q, receipt.runId);
  if (
    !item ||
    item.state === "cancelled" ||
    item.currentRunId !== receipt.runId ||
    run?.status !== "active" ||
    work?.generation !== receipt.generation ||
    work.commandId !== receipt.commandId
  )
    return null;
  return item.branchName;
}

export function publicationRecoveryHandler(
  store: Db,
  publish: PublishReceipt,
  now: () => number = Date.now,
) {
  return async (job: Job): Promise<void> => {
    const { receiptId } = (job.payload ?? {}) as { receiptId?: unknown };
    if (typeof receiptId !== "string") return;
    const receipt = await store.run((q) => runBundleSteps(q, { id: receiptId }));
    if (receipt?.status !== "ready" || !receipt.candidateSha || !receipt.outcome) return;
    const label = `publication recovery run=${receipt.runId} generation=${receipt.generation}`;
    try {
      const branch = await store.run((q) => currentBranchSteps(q, receipt));
      if (branch === null) {
        journal(`${label} skipped: the run, command or generation is no longer current`);
        return;
      }
      try {
        await publish(receipt, branch);
      } catch (error) {
        if (!(error instanceof BranchMovedError)) throw error;
        journal(`${label}: ${branch} moved to ${error.tip ?? "nothing"}; the turn runs again`);
        return;
      }
      const result = { ...(receipt.outcome as object), candidateSha: receipt.candidateSha };
      const payload = JSON.stringify(RunnerResultSchema.parse(result));
      const key = { runId: receipt.runId, generation: receipt.generation };
      const recorded = await store.transaction(function* (q) {
        if ((yield* currentBranchSteps(q, receipt)) === null) return false;
        if ((yield* runnerResultMatchesSteps(q, key, payload)) !== null) return false;
        const at = now();
        const { commandId } = receipt;
        const woke = yield* insertRunnerResultSteps(q, {
          ...key,
          commandId,
          payload,
          receivedAt: at,
        });
        yield* releaseTestPermitSteps(q, receipt.runId, at);
        return { woke };
      });
      if (recorded && recorded.woke) emitJobReady(store);
      journal(
        recorded
          ? `${label} published ${receipt.candidateSha} to ${branch}`
          : `${label} pushed ${receipt.candidateSha}, but the run had moved on`,
      );
    } finally {
      wakeRunWatches(store, receipt.runId);
    }
  };
}

export async function awaitRecoveredPublication(
  store: Db,
  work: LostWork,
  wait: () => Promise<void>,
): Promise<RunnerResult | null> {
  for (;;) {
    const status = await store.run((q) => jobStatusByKeySteps(q, jobKey(work)));
    if (status === null) return null;
    if (status !== "pending" && status !== "running") break;
    await wait();
  }
  const payload = await store.run((q) => runnerResultForCommandSteps(q, work, work.id));
  return payload === null ? null : RunnerResultSchema.parse(JSON.parse(payload));
}
