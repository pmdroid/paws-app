import { isAt } from "../core";
import { randomUUID } from "node:crypto";
import {
  checkTriggers,
  emitJobReady,
  enqueueOutboxOnceSteps,
  getLinearSessionGenerationSteps,
  restartSteps,
  latestHumanTurnSteps,
  fixRoundsSteps,
  countRebaseReturnsSteps,
  listRebaseReturnsSteps,
  getWorkItemSteps,
  recordReviewEscapeSteps,
  keepMergeQueuePlaceSteps,
  type Db,
  type Q,
  type RestartHandoff,
  type Steps,
  type WorkItemRecord,
} from "../db";
import type { askSteps, Asked, QuestionAsker } from "../questions";
import { rebaseBudget, type RebaseBudget, type RebaseConflict } from "./budget";
import type { FailedCiCheck } from "./ci-fix";

export type MergeReturnReason = "rebase-conflict" | "ci-failed" | "policy-invalid";

export type MergeRestart = (
  q: Q,
  item: WorkItemRecord,
  handoff: RestartHandoff,
) => Steps<{ id: number; armed: boolean } | null>;

export function* rebaseBudgetForSteps(
  q: Q,
  itemId: string,
  conflict: RebaseConflict,
  now: number,
): Steps<RebaseBudget> {
  const turn = yield* latestHumanTurnSteps(q, itemId);
  return rebaseBudget(yield* listRebaseReturnsSteps(q, itemId, turn), conflict, now);
}

/* Invariant: Reads what the restart needs from the repository before the transaction starts. */
export type PrepareRestart = (
  item: WorkItemRecord,
  reason: (typeof RESTART_REASONS)[MergeReturnReason],
) => Promise<MergeRestart>;

const RESTART_REASONS = {
  "rebase-conflict": "conflict",
  "ci-failed": "ci",
  "policy-invalid": "findings",
} as const;

export type MergeConflictNotice = { sessionId: string | null; pullNumber: number; head: string } & {
  base?: string | null;
};

/* Why: Tell the Linear session that main moved and the pull request went back to rebase. The key
 * carries the `merge-conflict:` prefix the activity gate lets through after the pull request
 * response, and the head, so a head is announced once. A thought, so the session shows the agent
 * working again.
 */
export function* postMergeConflictSteps(
  q: Q,
  item: WorkItemRecord,
  notice: MergeConflictNotice,
  now: number,
): Steps<void> {
  if (notice.sessionId === null) return;
  const generation = yield* getLinearSessionGenerationSteps(q, notice.sessionId);
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "activity",
    orderingKey: notice.sessionId,
    idempotencyKey: `merge-conflict:${generation}:${notice.head}`,
    delivery: "critical",
    payload: {
      id: randomUUID(),
      sessionId: notice.sessionId,
      itemId: item.id,
      issueId: item.linearIssueId,
      kind: "thought",
      body: `Main moved and #${notice.pullNumber} now conflicts with it. Rebasing onto main.`,
    },
    now,
  });
}

type MergeReturn = {
  item: WorkItemRecord;
  reason: MergeReturnReason;
  admit: (q: Q, returns: number) => Steps<boolean>;
  handoff: string;
  now: number;
  keepPlace?: boolean;
  record: (q: Q, jobId: number, attempt: number) => Steps<void>;
  announce: (q: Q, running: WorkItemRecord, attempt: number, key: string) => Steps<unknown>;
  failedChecks?: readonly FailedCiCheck[];
  pullNumber?: number | null;
  prepareRestart?: PrepareRestart;
  conflict?: MergeConflictNotice;
};

export async function returnToAgent(store: Db, input: MergeReturn): Promise<boolean> {
  const restart = await input.prepareRestart?.(input.item, RESTART_REASONS[input.reason]);
  const returned = await store.transaction((q) => returnToAgentSteps(q, input, restart));
  if (returned?.armed) emitJobReady(store);
  return returned !== null;
}

function* returnToAgentSteps(
  q: Q,
  input: MergeReturn,
  restart: MergeRestart = restartSteps,
): Steps<{ armed: boolean } | null> {
  const current = yield* getWorkItemSteps(q, input.item.id);
  if (!current || !isAt(current, "delivery") || current.cancelRequested) return null;
  const turn = yield* latestHumanTurnSteps(q, current.id);
  const returns =
    input.reason === "rebase-conflict"
      ? yield* countRebaseReturnsSteps(q, current.id, turn)
      : yield* fixRoundsSteps(q, current.id);
  if (!(yield* input.admit(q, returns))) return null;
  const round = `${turn}:${returns}`;
  yield* input.announce(q, current, returns + 1, `${current.id}:${input.reason}:${round}`);
  const jobKey = `${input.reason}:${current.id}:${round}`;
  if (input.keepPlace) yield* keepMergeQueuePlaceSteps(q, current.id);
  const handoff = {
    reason: RESTART_REASONS[input.reason],
    body: input.handoff,
    jobKey,
    now: input.now,
    fix: {
      triggers: {
        ...(input.failedChecks && {
          checks: checkTriggers(input.failedChecks),
        }),
        ...(input.conflict?.base && { base: input.conflict.base }),
      },
      ...(input.conflict && { headBefore: input.conflict.head }),
    },
  };
  const restarted = (yield* restart(q, current, handoff)) ?? {
    id: null,
    armed: false,
  };
  if (restarted.id === null) return null;
  if (input.conflict) yield* postMergeConflictSteps(q, current, input.conflict, input.now);
  if (input.reason === "ci-failed" && current.acceptedHead !== null)
    yield* recordReviewEscapeSteps(q, {
      triggerKey: jobKey,
      itemId: current.id,
      trigger: "ci",
      acceptedHead: current.acceptedHead,
      pullNumber: input.pullNumber ?? null,
      detail: {
        checks: (input.failedChecks ?? []).map((check) => ({
          name: check.name,
          failsOnBase: check.failsOnBase === true,
        })),
      },
      recordedAt: input.now,
    });
  yield* input.record(q, restarted.id, returns + 1);
  return { armed: restarted.armed };
}

type AskRest = Parameters<typeof askSteps> extends [unknown, unknown, ...infer Rest] ? Rest : never;

export type MergeAsk = (
  q: Q,
  asker: QuestionAsker & { workspace?: boolean },
  ...rest: AskRest
) => Steps<Asked>;

type MergeHelp = {
  itemId: string;
  body: string;
  now: number;
  session: (item: WorkItemRecord) => string | null;
  ask: MergeAsk;
  reason?: string;
  options?: readonly string[];
  keepState?: boolean;
};

export function askMergeHelp(store: Db, input: MergeHelp): Promise<boolean> {
  return store.transaction((q) => askMergeHelpSteps(q, input));
}

export function* askMergeHelpSteps(q: Q, input: MergeHelp): Steps<boolean> {
  const current = yield* getWorkItemSteps(q, input.itemId);
  if (!current || !isAt(current, "delivery") || current.cancelRequested) return false;
  const sessionId = input.session(current);
  if (sessionId === null) return false;
  yield* input.ask(
    q,
    {
      itemId: current.id,
      runId: current.currentRunId,
      sessionId,
      version: current.version,
      ...(input.keepState ? { workspace: true } : {}),
    },
    "ci-help",
    input.body,
    {
      now: input.now,
      reason: input.reason ?? "merge_help",
      ...(input.options ? { options: input.options } : {}),
    },
  );
  return true;
}
