import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  getWorkItemSteps,
  itemOpenRunnerWorkSteps,
  lastRunnerEventSequenceSteps,
  runnerEventsAfterSteps,
  runnerResultPayloadSteps,
  runnerWorkEndedSteps,
  type Db,
} from "../db";
import {
  RUNNER_HANDOVER_LIMIT_MS,
  RunnerResultSchema,
  type RunnerEvent,
  type RunnerHandoverFailure,
} from "../runner-protocol";
import type { RunnerWork } from "../runner-work";

const DELIVERY_GRACE_MS = 30_000;
const PUBLICATION_WAIT_MS = 30 * 60_000;

export type RunnerHandoverOutcome =
  | { status: "handed_over"; wipCommit: string | null }
  | { status: "finished" }
  | { status: "timed_out" }
  | { status: "failed"; reason: RunnerHandoverFailure }
  | { status: "unanswered" }
  | { status: "not_running" };

export function createRemoteHandover(options: {
  store: Db;
  work: RunnerWork;
  now?: () => number;
  pollIntervalMs?: number;
}) {
  const { store, work } = options;
  const now = options.now ?? Date.now;
  return async function handOverItem(
    itemId: string,
    signal?: AbortSignal,
  ): Promise<RunnerHandoverOutcome> {
    const request = await store.transaction(function* (q) {
      const row = yield* itemOpenRunnerWorkSteps(q, itemId);
      if (!row) return null;
      const at = now();
      yield* work.enqueueSteps(q, {
        id: randomUUID(),
        type: "handover",
        runId: row.runId,
        runnerId: row.runnerId,
        workspaceId: row.workspaceId,
        generation: row.generation,
        issuedAt: at,
        expiresAt: at + RUNNER_HANDOVER_LIMIT_MS,
      });
      const after = yield* lastRunnerEventSequenceSteps(q, row.runId, row.generation);
      return { ...row, after, deadline: at + RUNNER_HANDOVER_LIMIT_MS + DELIVERY_GRACE_MS };
    });
    if (!request) return { status: "not_running" };
    let after = request.after;
    let deadline = request.deadline;
    while (now() < deadline) {
      signal?.throwIfAborted();
      const ended = await store.run((q) =>
        runnerWorkEndedSteps(q, request.runId, request.generation),
      );
      const stored = await store.run((q) =>
        runnerResultPayloadSteps(q, request.runId, request.generation),
      );
      const result = stored === null ? null : RunnerResultSchema.parse(JSON.parse(stored));
      if (result?.handoverFailure) return { status: "failed", reason: result.handoverFailure };
      if (result && !result.handedOver) return { status: "finished" };
      if (result && ended) {
        const wipCommit = result.candidateSha ?? null;
        return wipCommit === null ||
          (await store.run((q) => getWorkItemSteps(q, itemId)))?.checkpoint?.wipCommit === wipCommit
          ? { status: "handed_over", wipCommit }
          : { status: "unanswered" };
      }
      if (ended) return { status: "unanswered" };
      const read = result
        ? { opened: [] as RunnerEvent[], last: after }
        : await store.run(function* (q) {
            const opened: RunnerEvent[] = [];
            let last = after;
            for (const row of yield* runnerEventsAfterSteps(q, {
              runId: request.runId,
              generation: request.generation,
              after,
              types: ["handover", "handover_interrupted"],
            })) {
              opened.push(yield* work.openEventSteps(q, row));
              last = row.sequence;
            }
            return { opened, last };
          });
      after = read.last;
      const events = read.opened.filter(
        (event) => event.type === "handover" || event.type === "handover_interrupted",
      );
      const failure = events.find(
        (event): event is Extract<RunnerEvent, { type: "handover" }> =>
          event.type === "handover" && !event.handedOver,
      );
      if (failure?.reason === "timeout") return { status: "timed_out" };
      if (failure) return { status: "failed", reason: failure.reason as RunnerHandoverFailure };
      if (events.length) deadline = Math.max(deadline, request.deadline + PUBLICATION_WAIT_MS);
      await delay(options.pollIntervalMs ?? 250, undefined, { signal });
    }
    return { status: "unanswered" };
  };
}
