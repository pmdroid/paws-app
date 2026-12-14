import { journal } from "../journal";
import {
  dueRunnerTurnWaitSteps,
  holdRunnerTurnWaitSteps,
  runnerTurnWaitClaimedSteps,
  wakeRunWatches,
  type Db,
  type Job,
  type Q,
  type Steps,
} from "../db";

/** How long a due wait whose command is still outstanding parks before it is checked again. */
export const RUNNER_TURN_WAIT_RECHECK_MS = 60_000;

export type RunnerTurnWaitOptions = {
  now?: () => number;
  instanceId?: string;
  /** Takes over `runId` from its gone owner while `guard` holds in the claiming transaction. */
  takeOver?: (only: { runId: string; guard: (q: Q) => Steps<boolean> }) => Promise<unknown>;
};

export function runnerTurnWaitHandler(store: Db, options: RunnerTurnWaitOptions = {}) {
  const now = options.now ?? Date.now;
  return async (job: Job): Promise<void> => {
    const due = await store.run((q) => dueRunnerTurnWaitSteps(q, job, options.instanceId, now()));
    if (due === null) return;
    const { runId } = due.wait;
    if (!wakeRunWatches(store, runId) && due.ownerGone && options.takeOver) {
      journal(`runner turn wait run=${runId} owner=${due.owner} gone, taking over`);
      await options.takeOver({
        runId,
        guard: (q) => runnerTurnWaitClaimedSteps(q, job, now()),
      });
    }
    await store.run((q) => holdRunnerTurnWaitSteps(q, job, now(), RUNNER_TURN_WAIT_RECHECK_MS));
  };
}
