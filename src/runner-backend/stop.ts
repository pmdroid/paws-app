import { setTimeout as delay } from "node:timers/promises";
import {
  cancelExecutionSteps,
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
  async function stop(runId: string, reason: string, store: Db) {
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
      await delay(options.pollIntervalMs ?? 250);
    }
    await store.transaction((q) => cancelExecutionSteps(q, id, reason, now()));
    emitJobReady(store);
  }
  return (runId: string, reason: string, store = options.store): Promise<void> =>
    stop(runId, reason, store).catch((error: unknown) =>
      journalCaught(error, "runner-backend.stopTurn", null),
    );
}
