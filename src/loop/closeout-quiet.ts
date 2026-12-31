import { CLOSEOUT_WAITS } from "../core";
import {
  cancelItemExecutionsSteps,
  cancelOpenJobsSteps,
  getWorkItemSteps,
  itemActivityFactsSteps,
  listAgentCloseoutSteps,
  listCloseoutProgressSteps,
  listLastWorkItemEventTimesSteps,
  listWaitsSteps,
  saveCloseoutRecoverySteps,
  type Db,
  type WorkItemRecord,
  type AgentCloseoutEvent,
  type CloseoutProgressRecord,
  type ItemActivityFacts,
} from "../db";
import type { RepositoryConfig } from "../repository-config";
import { CI_RECHECK_WAIT_MS } from "./ci-recheck";
import { RETRY_CLOSEOUT } from "./closeout-recovery";
import { askSteps } from "./operations";
import { pendingVisualReviewSteps, cancelVisualReviewQuestionSteps } from "./visual-review";

export type ChecksActivity = {
  running: boolean;
  since: number;
  resultAt?: number;
};

export function protectedCloseout(
  facts: ItemActivityFacts,
  checks: ChecksActivity | undefined,
  progress: CloseoutProgressRecord | undefined,
  now: number,
  ciWaitGraceMs: number,
) {
  return (
    facts.usagePause !== null ||
    (facts.ciWaitSince !== null && now - facts.ciWaitSince < ciWaitGraceMs) ||
    !!facts.slotWait?.runners.length ||
    progress?.steps.some(
      (step) =>
        step.state === "running" &&
        step.timeoutSeconds !== null &&
        now < (step.startedAt ?? progress.startedAt) + step.timeoutSeconds * 1000,
    )
  );
}

export function overdueCloseout(input: {
  now: number;
  minutes?: number;
  waited?: number;
  changedAt: number;
  head: string;
  records: CloseoutProgressRecord[];
  resultAt: number | undefined;
  agent: AgentCloseoutEvent[];
  facts: ItemActivityFacts;
  checks: ChecksActivity | undefined;
}) {
  const { now, records, facts, checks } = input;
  const since = Math.max(
    input.changedAt,
    checks?.resultAt ?? 0,
    input.resultAt ?? 0,
    ...records.flatMap((record) =>
      record.steps.map((s) =>
        s.state === "passed" || s.state === "failed" ? (s.finishedAt ?? 0) : 0,
      ),
    ),
    ...input.agent.map(({ at, progress: p }) =>
      p.head === input.head &&
      p.type === "finished" &&
      (p.state === "passed" || p.state === "failed")
        ? at
        : 0,
    ),
  );
  if (now - since - (input.waited ?? 0) < (input.minutes ?? 90) * 60_000) return null;
  const step = records
    .findLast((record) => record.decision !== "superseded")
    ?.steps.find((candidate) => candidate.state === "running");
  const activity = facts.slotWait
    ? facts.slotWait.model
      ? "Waiting for a model"
      : "Waiting for a runner"
    : step
      ? `Closeout ${step.kind} “${step.id}”`
      : "Closeout";
  return { activity, runner: facts.liveRunner ?? facts.pinnedRunner, since };
}

export type CloseoutMonitor = {
  candidateCiMaxWaitMs?: number;
  limits?: (item: WorkItemRecord) => Promise<RepositoryConfig["limits"]>;
  waiting?: (item: WorkItemRecord) => Promise<boolean>;
  cancel: (itemId: string) => Promise<void>;
  journal: (line: string) => void;
  checksActivity?: (id: string) => ChecksActivity | undefined;
};

export async function checkQuietCloseout(
  store: Db,
  id: string,
  now: number,
  input: CloseoutMonitor,
) {
  const item = await store.run((q) => getWorkItemSteps(q, id));
  if (!item || item.state !== "verifying" || item.cancelRequested || (await input.waiting?.(item)))
    return;
  const limits = await input.limits?.(item);
  const head = item.checkpoint?.wipCommit ?? "";
  const stillVerifying = (current: WorkItemRecord | null) =>
    current?.state === "verifying" &&
    !current.cancelRequested &&
    current.version === item.version &&
    current.currentRunId === item.currentRunId &&
    current.checkpoint?.wipCommit === item.checkpoint?.wipCommit;
  const quiet = await store.transaction(function* (q) {
    const current = yield* getWorkItemSteps(q, id, true);
    if (!current || !stillVerifying(current)) return null;
    if (
      (yield* listWaitsSteps(q, [id])).some(
        (row) => row.reason === "usage_pause" || Object.hasOwn(CLOSEOUT_WAITS, row.reason),
      )
    )
      return null;
    const changedAt = (yield* listLastWorkItemEventTimesSteps(q, [id])).get(id) ?? 0;
    const facts = yield* itemActivityFactsSteps(q, current, now);
    const records = (yield* listCloseoutProgressSteps(q, [id])).filter((p) => p.head === head);
    const last = records.findLast((p) => p.decision !== "superseded");
    const checks = input.checksActivity?.(id);
    const grace = Math.max(CI_RECHECK_WAIT_MS, input.candidateCiMaxWaitMs ?? 0) + 5 * 60_000;
    if (protectedCloseout(facts, checks, last, now, grace)) return null;
    const agent = yield* listAgentCloseoutSteps(q, item.currentRunId ? [item.currentRunId] : []);
    const overdue = overdueCloseout({
      now,
      minutes: limits?.closeout_quiet_minutes,
      changedAt,
      head,
      records,
      resultAt: current.checkpoint?.closeoutResultAt,
      waited: current.checkpoint?.closeoutWaitMs,
      agent,
      facts,
      checks,
    });
    if (!overdue) return null;
    yield* cancelItemExecutionsSteps(q, id, "Closeout made no progress", now);
    yield* cancelOpenJobsSteps(q, { itemId: id, reason: "Closeout made no progress", now });
    return { ...overdue, last };
  });
  if (!quiet) return;
  await input.cancel(id);
  await store.transaction(function* (q) {
    const current = yield* getWorkItemSteps(q, id, true);
    if (!current || !stillVerifying(current)) return;
    if (
      (yield* listWaitsSteps(q, [id])).some(
        (row) => row.reason === "usage_pause" || Object.hasOwn(CLOSEOUT_WAITS, row.reason),
      )
    )
      return;
    const visual = yield* pendingVisualReviewSteps(q, current);
    if (visual) yield* cancelVisualReviewQuestionSteps(q, visual.question.id, "cancelled", now);
    const summary = `${quiet.activity}${quiet.runner ? ` on runner ${quiet.runner}` : ""} has made no progress since ${new Date(quiet.since).toISOString().slice(0, 16).replace("T", " ")} UTC.`;
    const { question } = yield* askSteps(
      q,
      { itemId: id, runId: item.currentRunId, sessionId: item.sessionId },
      "closeout-help",
      `${summary} Retry Closeout on this head, or send back to the agent?`,
      { options: [RETRY_CLOSEOUT, "Send back to the agent"], now, reason: "closeout_quiet" },
    );
    yield* saveCloseoutRecoverySteps(q, {
      questionId: question.id,
      itemId: id,
      taskId: quiet.last?.taskId ?? id,
      base: item.checkpoint?.baseSha ?? "",
      head,
      policyDigest: quiet.last?.policyDigest ?? "",
      failedChecks: [],
      retryBaseline: [],
      summary,
    });
  });
}
