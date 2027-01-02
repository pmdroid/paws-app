import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { OUTBOX_ACTIVITY, ulid, type WorkItemState } from "../core";
import {
  RUNNER_CHECKPOINT_LIMIT_MS,
  runnerCommandEnvelope,
  savedRunnerCommand,
  type RunnerCommand,
  type RunnerEvent,
} from "../runner-protocol";
import type { Q, Steps } from "./db";
import {
  cancelExecutionSteps,
  executionSteps,
  failExecutionSteps,
  holdForSendingSteps,
  isOpenExecution,
  lockExecutionSteps,
  sendExecutionSteps,
  sendHeldExecutionSteps,
  setHeldStateSteps,
  type Execution,
} from "./executions";
import { heldForSending } from "./execution-kinds";
import { getWorkItemSteps, saveCheckpointSteps, type WorkItemRecord } from "./items";
import { jsonField, jsonText } from "./json-text";
import { enqueueOutboxOnceSteps } from "./outbox";
import { RUNNER_ONLINE_MS } from "./runner-lease";
import {
  endRunnerWorkSteps,
  insertRunnerCommandSteps,
  openRunnerWorkCommandSteps,
  runnerHandoverSentSteps,
} from "./runner-work";
import { pullRequestOpenPostedSteps } from "./session-done";
import { branchHeldByOtherItemSteps } from "./work-item-fields";
import { itemOwnerScopeRowSteps } from "./runner-eligibility";
import { linkStepSteps } from "./work-place";
import { workStartSteps } from "./work-start";

type TurnCommand = Extract<RunnerCommand, { type: "run" }>;

/* Invariant: What an agent's turn started with. It names the attempt before it in the same run and how that one ended. */
export type TurnInput = {
  runId: string;
  runnerId: string;
  profile: Pick<TurnCommand["profile"], "agent" | "model" | "effort">;
  account: string | null;
  after?: { execution: string; reason: string | null };
};

export const TURN_TIME_LIMIT = "The turn reached its time limit.";
export const TURN_TAKEN_OVER = "Another run took the work over.";

const DELIVERY_GRACE_MS = 30_000;

/* Invariant: One key for all turns of an item, so two of them are never open at the same time. */
export const TURN = "turn:";
export const turnKey = (itemId: string) => `${TURN}${itemId}`;

/* Invariant: The next turn of work that waits for a slot, or that got one and has no command yet. */
export function* heldTurnSteps(q: Q, itemId: string): Steps<Execution | null> {
  const { execution: e, workExecution: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: e.id })
      .from(e)
      .innerJoin(w, eq(w.executionId, e.id))
      .where(and(eq(w.itemId, itemId), heldForSending(e))),
  );
  return row ? yield* executionSteps(q, row.id) : null;
}

/* Invariant: Called with the lock of the item, in the transaction that moves it. Queued work always has a turn that waits. Work
 * that starts keeps it until its command is there, and everybody else lets go of it.
 */
export function* holdTurnSteps(
  q: Q,
  itemId: string,
  state: WorkItemState,
  now: number,
): Steps<void> {
  const held = yield* heldTurnSteps(q, itemId);
  if (state === "running" || state === "recovering") {
    if (held && state === "running") yield* setHeldStateSteps(q, held.id, "working");
    return;
  }
  if (state !== "queued") {
    if (held) yield* cancelExecutionSteps(q, held.id, "The work stopped before this turn.", now);
    return;
  }
  if (held) return yield* setHeldStateSteps(q, held.id, "waiting");
  const { workflowRun: r } = q.t;
  const run = yield* q.one(
    q.orm
      .select({ workspaceId: r.workspaceId })
      .from(r)
      .where(and(eq(r.itemId, itemId), isNull(r.endedAt))),
  );
  if (!run) return;
  const scope = yield* itemOwnerScopeRowSteps(q, itemId);
  const sent = yield* itemTurnSteps(q, itemId);
  if (sent && isOpenExecution(sent.state) && sent.state !== "stopping")
    yield* cancelExecutionSteps(q, sent.id, "Paws started the turn again.", now);
  const id = yield* holdForSendingSteps(
    q,
    {
      ...{ workspaceId: run.workspaceId, team: scope?.teamId ?? null, kind: "runner" },
      ...{ key: turnKey(itemId), input: {}, changes: false, limitMs: 1 },
      allowedBy: scope?.startedBy ?? null,
    },
    now,
  );
  yield* q.exec(
    q.orm.insert(q.t.workExecution).values({ executionId: id, itemId, purpose: "implement" }),
  );
  yield* linkStepSteps(q, itemId, "implement", id);
}

/* Invariant: The newest turn of the item's agent that was sent to a machine, open or over. */
export function* itemTurnSteps(q: Q, itemId: string): Steps<Execution | null> {
  const { execution: e, workExecution: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: e.id })
      .from(e)
      .innerJoin(w, eq(w.executionId, e.id))
      .where(and(eq(w.itemId, itemId), eq(w.purpose, "implement"), isNotNull(e.dispatchId)))
      .orderBy(desc(e.number))
      .limit(1),
  );
  return row ? yield* executionSteps(q, row.id) : null;
}

export const turnRunId = (turn: Execution) => (turn.input as TurnInput).runId;

/* Why: Its time counts from the command, and not from when the work began to wait for its slot. */
const issuedAt = (envelope: SQLWrapper) =>
  sql`(${envelope}->'payload'->>'issuedAt')::bigint`.mapWith(Number);

/* Invariant: When the newest turn of this run reaches its own limit, also while a stop gives it less time. */
export function* turnLimitAtSteps(q: Q, runId: string): Steps<number | null> {
  const { execution: e, runnerCommand: c, runnerWork: r } = q.t;
  const work = yield* q.one(
    q.orm
      .select({ issuedAt: issuedAt(c.envelope), limitMs: e.limitMs })
      .from(r)
      .innerJoin(e, eq(e.id, r.executionId))
      .innerJoin(c, eq(c.id, e.dispatchId))
      .where(eq(r.runId, runId)),
  );
  return work ? work.issuedAt + work.limitMs : null;
}

/* Invariant: A turn that is still the newest of its item, with the command it sent. */
export function* followedTurnSteps(q: Q, itemId: string, id: string) {
  const { execution: e, runnerCommand: c, runnerWork: w } = q.t;
  if ((yield* itemTurnSteps(q, itemId))?.id !== id) return null;
  const row = yield* q.one(
    q.orm
      .select({
        envelope: jsonText(c.envelope),
        cursor: w.consumedSequence,
        issuedAt: issuedAt(c.envelope),
        limitMs: e.limitMs,
      })
      .from(e)
      .innerJoin(c, eq(c.id, e.dispatchId))
      .innerJoin(w, and(eq(w.runId, c.runId), eq(w.generation, c.generation)))
      .where(eq(e.id, id)),
  );
  return row ? { ...row, limitAt: row.issuedAt + row.limitMs } : null;
}

export function* turnOfCommandSteps(q: Q, commandId: string): Steps<string | null> {
  const { execution: e, workExecution: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: e.id })
      .from(e)
      .innerJoin(w, eq(w.executionId, e.id))
      .where(and(eq(e.dispatchId, commandId), eq(w.purpose, "implement"))),
  );
  return row?.id ?? null;
}

/* Invariant: Why Paws itself let go of this turn, and whoever did that says what happens next. */
export function* turnStoppedSteps(q: Q, id: string): Steps<string | null> {
  const turn = yield* executionSteps(q, id);
  return turn?.state === "cancelled" && turn.reason !== TURN_TIME_LIMIT
    ? (turn.reason ?? "")
    : null;
}

type Worked = Pick<WorkItemRecord, "id" | "currentRunId">;

/* Invariant: Who works on the item now. An open turn says it itself. Between two turns it is the run of the last one. */
export function* itemWorkRunSteps(q: Q, item: Worked): Steps<string | null> {
  return (yield* itemWorkRunsSteps(q, [item])).get(item.id)!;
}

export function* itemWorkRunsSteps(
  q: Q,
  items: readonly Worked[],
): Steps<Map<string, string | null>> {
  const runs = new Map(items.map((item) => [item.id, item.currentRunId]));
  if (!items.length) return runs;
  const { execution: e, workExecution: w } = q.t;
  const open = yield* q.all(
    q.orm
      .select({ itemId: w.itemId, runId: jsonField(e.input, "runId") })
      .from(w)
      .innerJoin(e, eq(e.id, w.executionId))
      .where(
        and(
          ...[inArray(w.itemId, [...runs.keys()]), eq(w.purpose, "implement")],
          ...[isNull(e.endedAt), isNotNull(e.dispatchId)],
        ),
      ),
  );
  for (const { itemId, runId } of open) runs.set(itemId, runId);
  return runs;
}

export const itemTurnOpen = (itemId: SQL) => sql`EXISTS (SELECT 1 FROM work_execution own
  JOIN execution turn ON turn.id = own.execution_id
  WHERE own.item_id = ${itemId} AND own.purpose = 'implement' AND turn.ended_at IS NULL
    AND turn.dispatch_id IS NOT NULL)`;

/* Invariant: The open turn that this run has on a machine. Locks the item, then the turn, and the caller the machine. */
export function* lockOpenTurnSteps(q: Q, runId: string): Steps<Execution | null> {
  const { execution: e, runnerWork: r, workExecution: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: e.id, itemId: w.itemId })
      .from(r)
      .innerJoin(w, eq(w.executionId, r.executionId))
      .innerJoin(e, eq(e.id, w.executionId))
      .where(and(eq(r.runId, runId), eq(w.purpose, "implement"), isNull(e.endedAt))),
  );
  if (!row) return null;
  yield* getWorkItemSteps(q, row.itemId, true);
  const turn = yield* lockExecutionSteps(q, row.id);
  return turn && isOpenExecution(turn.state) ? turn : null;
}

/* Invariant: The caller has locked the item, and locks the machine after this. */
export function* lockItemTurnSteps(q: Q, itemId: string): Steps<void> {
  const turn = yield* itemTurnSteps(q, itemId);
  if (turn && isOpenExecution(turn.state)) yield* lockExecutionSteps(q, turn.id);
}

/* Invariant: Called in the transaction that saves the command. The turn before it ends here, if nobody ended it. */
export function* sendTurnSteps(
  q: Q,
  command: TurnCommand,
  until: number,
  now: number,
): Steps<string> {
  const { itemId, runId, runnerId, profile } = command;
  const last = yield* itemTurnSteps(q, itemId);
  if (last && isOpenExecution(last.state)) {
    if (turnRunId(last) === runId) yield* endRunnerWorkSteps(q, runId, command.generation - 1, now);
    yield* cancelExecutionSteps(q, last.id, "Paws started the turn again.", now);
  }
  const newest = yield* lastTurnSteps(q, command.workspaceId, itemId);
  const before = newest && turnRunId(newest) === runId ? newest : null;
  const start = yield* workStartSteps(q, itemId);
  const input: TurnInput = {
    ...{ runId, runnerId, account: command.account?.accountId ?? null },
    profile: { agent: profile.agent, model: profile.model, effort: profile.effort },
    ...(before ? { after: { execution: before.id, reason: before.reason } } : {}),
  };
  const ask = {
    team: (yield* itemOwnerScopeRowSteps(q, itemId))?.teamId ?? null,
    input,
    allowedBy: start?.startedBy ?? null,
    limitMs: Math.max(1, until - command.issuedAt),
  };
  const sent = { dispatchId: command.id, until };
  const base = command.repository.baseSha;
  const { workExecution: w } = q.t;
  const held = yield* heldTurnSteps(q, itemId);
  if (held) {
    yield* sendHeldExecutionSteps(q, held.id, ask, sent, now);
    yield* q.exec(q.orm.update(w).set({ base }).where(eq(w.executionId, held.id)));
  }
  // Why: A turn after one that got lost never waited, because the work kept its slot.
  const id =
    held?.id ??
    (yield* sendExecutionSteps(
      q,
      {
        ...{ workspaceId: command.workspaceId, kind: "runner", key: turnKey(itemId) },
        ...{ ...ask, changes: false },
      },
      sent,
      now,
    ));
  if (!held)
    yield* q.exec(q.orm.insert(w).values({ executionId: id, itemId, purpose: "implement", base }));
  yield* linkStepSteps(q, itemId, "implement", id);
  return id;
}

/* Invariant: The newest number that a run has, also one that failed before its command was there. A turn that only waited has none. */
export function* lastTurnSteps(q: Q, workspaceId: string, itemId: string): Steps<Execution | null> {
  const { execution: e } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: e.id })
      .from(e)
      .where(
        and(
          ...[eq(e.workspaceId, workspaceId), eq(e.key, turnKey(itemId))],
          isNotNull(jsonField(e.input, "runId")),
        ),
      )
      .orderBy(desc(e.number))
      .limit(1),
  );
  return row ? yield* executionSteps(q, row.id) : null;
}

/* Invariant: Whoever lets go of the machine of a run ends its turn here, in the same transaction. */
export function* endTurnSteps(
  q: Q,
  turn: Execution | null,
  how: { failed: string } | { cancelled: string },
  now: number,
): Steps<void> {
  if (!turn) return;
  if ("failed" in how) yield* failExecutionSteps(q, turn.id, how.failed, now);
  else yield* cancelExecutionSteps(q, turn.id, how.cancelled, now);
}

/* Invariant: Asks the runner to save the work of a turn that ends. Null when it can't: the runner never began, is gone,
 * already moves the session, or another item has the branch now.
 */
export function* stopTurnSteps(q: Q, runId: string, now: number): Steps<number | null> {
  const row = yield* openRunnerWorkCommandSteps(q, runId);
  if (!row || (row.acknowledgedAt === null && row.confirmedAt === null && row.lastSequence === 0))
    return null;
  const command = savedRunnerCommand(row.envelope) as RunnerCommand;
  if (command.type !== "run" || command.checkpoint === false) return null;
  if (yield* runnerHandoverSentSteps(q, runId, row.generation)) return null;
  if ((row.lastSeen ?? 0) <= now - RUNNER_ONLINE_MS) return null;
  const item = yield* getWorkItemSteps(q, command.itemId);
  if (
    !item ||
    ((item.cancelRequested || item.state === "cancelled") &&
      (yield* branchHeldByOtherItemSteps(q, item.branchName, item.id)))
  )
    return null;
  const { runnerId, workspaceId, generation } = row;
  const expiresAt = now + RUNNER_CHECKPOINT_LIMIT_MS;
  const ask = { id: ulid(now), runnerId, runId, generation, expiresAt };
  yield* insertRunnerCommandSteps(q, {
    ...ask,
    kind: "checkpoint",
    envelope: runnerCommandEnvelope({ ...ask, type: "checkpoint", workspaceId, issuedAt: now }),
  });
  return expiresAt + DELIVERY_GRACE_MS;
}

/* Invariant: Over at once, with the reason of the stop. A turn that nobody stops only saved its work in between. */
export function* endStoppedTurnSteps(q: Q, runId: string, now: number): Steps<boolean> {
  const turn = yield* lockOpenTurnSteps(q, runId);
  if (turn?.state !== "stopping") return false;
  yield* cancelExecutionSteps(q, turn.id, turn.reason!, now);
  return true;
}

// Why: Item states in which a stop ended the work, so the saved commit is worth a line in the item's session.
const STOPPED = new Set(["failed", "paused", "awaiting_input", "cancelled", "manual"]);

export function* recordTurnCheckpointSteps(
  q: Q,
  command: TurnCommand,
  event: Extract<RunnerEvent, { type: "checkpoint" }>,
  now: number,
): Steps<void> {
  const { sha, dropped, reason } = event;
  if (!sha || dropped !== undefined) return;
  const item = yield* getWorkItemSteps(q, command.itemId);
  if (!item || (yield* itemWorkRunSteps(q, item)) !== command.runId) return;
  const { baseSha, mainSha } = command.repository;
  const { checkpointMain: _, ...checkpoint } = item.checkpoint ?? {
    phase: "running" as const,
    baseSha,
  };
  yield* saveCheckpointSteps(q, item.id, {
    ...checkpoint,
    wipCommit: sha,
    ...(mainSha ? { checkpointMain: { sha, main: mainSha } } : {}),
  });
  if (reason !== "stop" || !STOPPED.has(item.state)) return;
  if (yield* pullRequestOpenPostedSteps(q, item.id)) return;
  const sessionId = item.sessionKey ?? item.id;
  yield* enqueueOutboxOnceSteps(q, {
    target: OUTBOX_ACTIVITY.target,
    op: OUTBOX_ACTIVITY.op,
    orderingKey: sessionId,
    idempotencyKey: `checkpoint-saved:${command.runId}:${sha}`,
    payload: {
      sessionId,
      kind: "thought",
      body: `Saved the work so far at ${sha.slice(0, 7)} before stopping.`,
    },
    now,
  });
}

/* Invariant: The command of the newest turn when that one was stopped at its limit. Whoever follows the item counts the
 * turn against the item's limits before it starts another one.
 */
export function* turnAtLimitSteps(q: Q, itemId: string, runId: string): Steps<string | null> {
  const turn = yield* itemTurnSteps(q, itemId);
  const limited = turn?.state === "cancelled" && turn.reason === TURN_TIME_LIMIT;
  return limited && turnRunId(turn) === runId ? turn.dispatchId : null;
}
