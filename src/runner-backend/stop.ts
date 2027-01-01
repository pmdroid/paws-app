import { setTimeout as delay } from "node:timers/promises";
import {
  emitJobReady,
  executionSteps,
  isOpenExecution,
  lockOpenTurnSteps,
  stopExecutionSteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";

/* Invariant: Resolves once the turn of the run is over. The runner saves the work before that if it can. The job of the
 * execution does the same when this control plane dies while it waits.
 */
export function createTurnStop(options: {
  store: Db;
  now?: () => number;
  pollIntervalMs?: number;
}) {
  const now = options.now ?? Date.now;
  async function stop(runId: string, reason: string, store: Db, signal?: AbortSignal) {
    const stopping = await store.transaction(function* (q) {
      const turn = yield* lockOpenTurnSteps(q, runId);
      const until = turn && (yield* stopExecutionSteps(q, turn.id, reason, now()));
      return turn && until !== null ? { id: turn.id, until } : null;
    });
    if (!stopping) return;
    const { id, until } = stopping;
    while (now() < until) {
      const turn = await store.run((q) => executionSteps(q, id));
      if (!turn || !isOpenExecution(turn.state)) return;
      await delay(options.pollIntervalMs ?? 250, undefined, { signal });
    }
    // Invariant: The turn can have been stopping already, and then it ends with the reason of whoever came first.
    await store.transaction((q) => stopExecutionSteps(q, id, reason, now()));
    emitJobReady(store);
  }
  return (
    runId: string,
    reason: string,
    store = options.store,
    signal?: AbortSignal,
  ): Promise<void> =>
    stop(runId, reason, store, signal).catch((error: unknown) => {
      // Why: Whoever goes on with the work finds the turn stopping, and its own job ends it.
      if (!signal?.aborted) journalCaught(error, "runner-backend.stopTurn", null);
    });
}
