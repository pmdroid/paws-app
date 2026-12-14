import { holdRunnerTurnWaitSteps, type Db, type Job } from "../db";

/** How long a due wait whose command is still outstanding parks before it is checked again. */
export const RUNNER_TURN_WAIT_RECHECK_MS = 60_000;

/**
 * Handles a due `runner.turn` wait. The worker that dispatched the command still watches its
 * turn, so a wait for an outstanding command parks again, and a stale one completes.
 */
export function runnerTurnWaitHandler(store: Db, now: () => number = Date.now) {
  return async (job: Job): Promise<void> => {
    await store.run((q) => holdRunnerTurnWaitSteps(q, job, now(), RUNNER_TURN_WAIT_RECHECK_MS));
  };
}
