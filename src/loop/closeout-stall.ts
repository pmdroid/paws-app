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
  listWorkItemsByStatesSteps,
  saveCloseoutRecoverySteps,
  type WorkItemRecord,
  type Db,
} from "../db";
import type { RepositoryConfig } from "../repository-config";
import { overdueCloseout, protectedCloseout, type ChecksActivity } from "./closeout-quiet";
import { CI_RECHECK_WAIT_MS } from "./ci-recheck";
import { RETRY_CLOSEOUT } from "./closeout-recovery";
import { askSteps } from "./operations";

const QUIET_WITHOUT_RUNNER_MS = 15 * 60_000;

export async function recoverStalledCloseout(
  store: Db,
  input: {
    now: number;
    candidateCiMaxWaitMs?: number;
    limits?: (item: WorkItemRecord) => Promise<RepositoryConfig["limits"]>;
    waiting?: (item: WorkItemRecord) => Promise<boolean>;
    cancel: (itemId: string) => Promise<void>;
    journal: (line: string) => void;
    checksActivity?: (itemId: string) => ChecksActivity | undefined;
  },
): Promise<void> {
  const ciWaitGraceMs = Math.max(CI_RECHECK_WAIT_MS, input.candidateCiMaxWaitMs ?? 0) + 5 * 60_000;
  const items = await store.run(function* (q) {
    const verifying = (yield* listWorkItemsByStatesSteps(q, ["verifying"])).filter(
      (item) => !item.cancelRequested,
    );
    if (verifying.length === 0) return [];
    return verifying;
  });
  if (items.length === 0) return;
  const ids = items.map((item) => item.id);
  const keyOf = (item: WorkItemRecord) =>
    `closeout-stall:${item.id}:${item.checkpoint?.wipCommit ?? ""}`;
  const times = await store.run((q) => listLastWorkItemEventTimesSteps(q, ids));
  const keysFor = (item: WorkItemRecord) => [keyOf(item), `${keyOf(item)}:2`, `${keyOf(item)}:3`];
  const jobs = await store.run((q) => listJobsSteps(q, items.flatMap(keysFor)));
  for (const item of items) {
    const id = item.id;
    const head = item.checkpoint?.wipCommit ?? "";
    const changedAt = times.get(id) ?? 0;
    if (input.now - changedAt < QUIET_WITHOUT_RUNNER_MS) continue;
    const stillVerifying = (current: WorkItemRecord | null) =>
      current?.state === "verifying" &&
      !current.cancelRequested &&
      current.version === item.version &&
      current.currentRunId === item.currentRunId &&
      current.checkpoint?.wipCommit === item.checkpoint?.wipCommit;
    const keys = keysFor(item);
    const retries = jobs.filter((job) => keys.some((key) => key === job.jobKey));
    /* Invariant: A failed cancel must not stop the sweep: the job would go dead and strand the
     * other items.
     */
    try {
      if (await input.waiting?.(item)) continue;
      const limits = await input.limits?.(item);
      const limit = limits?.closeout_stall_retries ?? 1;
      // Invariant: Fence the old job before joining it, preventing a competing finalizer recovery.
      const stalled = await store.transaction(function* (q) {
        const current = yield* getWorkItemSteps(q, id, true);
        if (!stillVerifying(current)) return null;
        const facts = yield* itemActivityFactsSteps(q, item, input.now);
        const records = yield* listCloseoutProgressSteps(q, [id]);
        const candidate = records.filter((p) => p.head === head);
        const last = candidate.findLast((p) => p.decision !== "superseded");
        const checks = input.checksActivity?.(id);
        if (protectedCloseout(facts, checks, last, input.now, ciWaitGraceMs)) return null;
        const agent = yield* listAgentCloseoutSteps(
          q,
          item.currentRunId ? [item.currentRunId] : [],
        );
        const quiet = overdueCloseout({
          now: input.now,
          minutes: limits?.closeout_quiet_minutes,
          changedAt,
          head,
          records: candidate,
          resultAt: current?.checkpoint?.closeoutResultAt,
          agent,
          facts,
          checks,
        });
        if (
          !quiet &&
          (checks?.running ||
            facts.liveRunner !== null ||
            facts.slotWait !== null ||
            facts.heldSince !== null)
        )
          return null;
        const runnerEventAt = item.currentRunId
          ? yield* lastRunnerWorkEventTimeSteps(q, item.currentRunId)
          : null;
        const since = Math.max(
          checks?.since ?? 0,
          changedAt,
          ...retries.map((retry) => retry.createdAt),
          runnerEventAt ?? 0,
          ...records.map((p) => p.updatedAt),
          ...agent.map((e) => e.at),
        );
        if (!quiet && input.now - since < QUIET_WITHOUT_RUNNER_MS) return null;
        yield* cancelOpenJobsSteps(q, { itemId: id, reason: "Closeout stalled", now: input.now });
        return { quiet, last, since };
      });
      if (!stalled) continue;
      const { quiet, last, since } = stalled;
      await input.cancel(id);
      const enqueued = await store.transaction(function* (q) {
        const current = yield* getWorkItemSteps(q, id);
        if (!stillVerifying(current)) return false;
        if (!quiet && retries.length < limit) {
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
        const summary = quiet
          ? `${quiet.activity}${quiet.runner ? ` on runner ${quiet.runner}` : ""} has made no progress since ${new Date(quiet.since).toISOString().slice(0, 16).replace("T", " ")} UTC.`
          : `Closeout stalled after ${retries.length} automatic retries.`;
        const { question } = yield* askSteps(
          q,
          { itemId: id, runId: item.currentRunId, sessionId: item.sessionId },
          "closeout-help",
          `${summary} Retry Closeout on this head, or send back to the agent?`,
          {
            options: [RETRY_CLOSEOUT, "Send back to the agent"],
            now: input.now,
            reason: quiet ? "closeout_quiet" : "closeout_stalled",
          },
        );
        yield* saveCloseoutRecoverySteps(q, {
          questionId: question.id,
          itemId: id,
          taskId: last?.taskId ?? id,
          base: item.checkpoint?.baseSha ?? "",
          head,
          policyDigest: last?.policyDigest ?? "",
          failedChecks: [],
          retryBaseline: [],
          summary,
        });
        return false;
      });
      if (enqueued) emitJobReady(store);
    } catch (error) {
      journalCaught(error, "closeout-stall.recover", id, undefined, input.journal);
    }
  }
}
