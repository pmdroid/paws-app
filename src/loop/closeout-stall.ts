import { JOB_KIND, journalCaught } from "../core";
import {
  cancelOpenJobsSteps,
  emitJobReady,
  enqueueJobOnceSteps,
  getWorkItemSteps,
  itemActivityFactsSteps,
  lastRunnerWorkEventTimeSteps,
  listAgentCloseoutSteps,
  listCloseoutProgressSteps,
  listJobsSteps,
  listLastWorkItemEventTimesSteps,
  listPresentItemsOfDelegationsSteps,
  listWorkItemsByStatesSteps,
  saveCloseoutRecoverySteps,
  type WorkItemRecord,
  type Db,
} from "../db";
import { CI_RECHECK_WAIT_MS } from "./ci-recheck";
import { RETRY_CLOSEOUT } from "./closeout-recovery";
import { askSteps } from "./operations";
import { questionSession } from "./item-reads";

const QUIET_WITHOUT_RUNNER_MS = 15 * 60_000;

export async function recoverStalledCloseout(
  store: Db,
  input: {
    now: number;
    candidateCiMaxWaitMs?: number;
    retryLimit?: (item: WorkItemRecord) => Promise<number | undefined>;
    cancel: (itemId: string) => Promise<void>;
    journal: (line: string) => void;
    checksActivity?: (itemId: string) => { since: number; running: boolean } | undefined;
  },
): Promise<void> {
  const ciWaitGraceMs = Math.max(CI_RECHECK_WAIT_MS, input.candidateCiMaxWaitMs ?? 0) + 5 * 60_000;
  const items = await store.run(function* (q) {
    const verifying = (yield* listWorkItemsByStatesSteps(q, ["verifying"])).filter(
      (item) => !item.cancelRequested && questionSession(item) !== null,
    );
    if (verifying.length === 0) return [];
    const present = new Set(
      (yield* listPresentItemsOfDelegationsSteps(q, [
        ...new Set(verifying.map((item) => item.delegationId)),
      ])).map((item) => item.id),
    );
    return verifying.filter((item) => item.linearIssueId === null || present.has(item.id));
  });
  if (items.length === 0) return;
  const ids = items.map((item) => item.id);
  const keyOf = (item: WorkItemRecord) =>
    `closeout-stall:${item.id}:${item.checkpoint?.wipCommit ?? ""}`;
  const times = await store.run((q) => listLastWorkItemEventTimesSteps(q, ids));
  const progress = await store.run((q) => listCloseoutProgressSteps(q, ids));
  const keysFor = (item: WorkItemRecord) => [keyOf(item), `${keyOf(item)}:2`, `${keyOf(item)}:3`];
  const jobs = await store.run((q) => listJobsSteps(q, items.flatMap(keysFor)));
  for (const item of items) {
    const id = item.id;
    const head = item.checkpoint?.wipCommit ?? "";
    const records = progress.filter((p) => p.itemId === id);
    const keys = keysFor(item);
    const retries = jobs.filter((job) => keys.some((key) => key === job.jobKey));
    const agentCloseout = await store.run((q) =>
      listAgentCloseoutSteps(q, item.currentRunId ? [item.currentRunId] : []),
    );
    const checks = input.checksActivity?.(id);
    const facts = await store.run((q) => itemActivityFactsSteps(q, item, input.now));
    if (
      checks?.running ||
      (facts.ciWaitSince !== null && input.now - facts.ciWaitSince < ciWaitGraceMs) ||
      facts.liveRunner !== null ||
      facts.slotWait !== null ||
      facts.heldSince !== null ||
      facts.usagePause
    )
      continue;
    const runnerEventAt = item.currentRunId
      ? await store.run((q) => lastRunnerWorkEventTimeSteps(q, item.currentRunId!))
      : null;
    const since = Math.max(
      checks?.since ?? 0,
      times.get(id) ?? 0,
      ...retries.map((retry) => retry.createdAt),
      runnerEventAt ?? 0,
      ...records.map((p) => p.updatedAt),
      ...agentCloseout.map((e) => e.at),
    );
    if (input.now - since < QUIET_WITHOUT_RUNNER_MS) continue;
    /* Invariant: A failed cancel must not stop the sweep: the job would go dead and strand the
     * other items.
     */
    try {
      const limit = (await input.retryLimit?.(item)) ?? 1;
      // Invariant: Fence the old job before joining it, preventing a competing finalizer recovery.
      await store.run((q) =>
        cancelOpenJobsSteps(q, { itemId: id, reason: "Closeout stalled", now: input.now }),
      );
      await input.cancel(id);
      const enqueued = await store.transaction(function* (q) {
        const current = yield* getWorkItemSteps(q, id);
        if (current?.state !== "verifying" || current.version !== item.version) return false;
        if (retries.length < limit) {
          const { inserted } = yield* enqueueJobOnceSteps(q, {
            queue: JOB_KIND.reverify,
            jobKey: keys[retries.length]!,
            payload: { itemId: id },
            now: input.now,
          });
          input.journal(
            `closeout stalled for ${Math.floor((input.now - since) / 60_000)} min, ${limit === 1 ? "re-running once" : `retry ${retries.length + 1} of ${limit}`}`,
          );
          return inserted;
        }
        const { question } = yield* askSteps(
          q,
          { itemId: id, runId: item.currentRunId, sessionId: item.sessionId },
          "closeout-help",
          `Closeout stalled after ${retries.length} automatic retries. Retry Closeout on this head, or send back to the agent?`,
          {
            options: [RETRY_CLOSEOUT, "Send back to the agent"],
            now: input.now,
            reason: "closeout_stalled",
          },
        );
        const last = records.filter((p) => p.head === head).at(-1);
        yield* saveCloseoutRecoverySteps(q, {
          questionId: question.id,
          itemId: id,
          taskId: last?.taskId ?? id,
          base: item.checkpoint?.baseSha ?? "",
          head,
          policyDigest: last?.policyDigest ?? "",
          failedChecks: [],
          retryBaseline: [],
          summary: `Closeout stalled on the same head after ${retries.length} automatic retries.`,
        });
        return false;
      });
      if (enqueued) emitJobReady(store);
    } catch (error) {
      journalCaught(error, "closeout-stall.recover", id, undefined, input.journal);
    }
  }
}
