import { and, desc, eq, lt } from "drizzle-orm";
import { agentCredentialCiphertextSteps } from "./agent-account-credentials";
import { readSettingSteps } from "./settings";
import { type Q, type Steps, type Db } from "./db";

/**
 * `moving` while the runner hands the session over or Paws places it, `waiting` while no runner
 * is eligible, and `stayed` when the runner kept the session.
 */
export type RunnerSessionMoveStatus = "moving" | "waiting" | "stayed";
export type RunnerSessionMove = { status: RunnerSessionMoveStatus; reason: string | null };

type MoveRequest = { runId: string; runnerId: string; userId: string | null; now: number };

export function* requestRunnerSessionMoveSteps(q: Q, input: MoveRequest): Steps<void> {
  const moveTable = q.t.runnerSessionMove;
  const move = {
    runnerId: input.runnerId,
    requestedBy: input.userId,
    status: "moving",
    reason: null,
    updatedAt: input.now,
  };
  yield* q.exec(
    q.orm
      .insert(moveTable)
      .values({ runId: input.runId, ...move })
      .onConflictDoUpdate({ target: moveTable.runId, set: move }),
  );
}

/** Starts or restarts the move of `runId` off `runnerId`. */
export async function requestRunnerSessionMove(store: Db, input: MoveRequest): Promise<void> {
  await store.run((q) => requestRunnerSessionMoveSteps(q, input));
}

type MoveNote = {
  runId: string;
  runnerId: string;
  status: RunnerSessionMoveStatus;
  reason: string | null;
  now: number;
};

export function* noteRunnerSessionMoveSteps(q: Q, input: MoveNote): Steps<void> {
  const moveTable = q.t.runnerSessionMove;
  const move = {
    runnerId: input.runnerId,
    status: input.status,
    reason: input.reason,
    updatedAt: input.now,
  };
  yield* q.exec(
    q.orm
      .insert(moveTable)
      .values({ runId: input.runId, requestedBy: null, ...move })
      .onConflictDoUpdate({ target: moveTable.runId, set: move }),
  );
}

/** Records how the move of `runId` off `runnerId` stands, creating it for a move Paws started. */
export async function noteRunnerSessionMove(store: Db, input: MoveNote): Promise<void> {
  await store.run((q) => noteRunnerSessionMoveSteps(q, input));
}

/** Forgets the move of `runId` off `runnerId`, as when the run ended before it moved. */
export function* clearRunnerSessionMoveSteps(q: Q, runId: string, runnerId: string): Steps<void> {
  yield* q.exec(q.orm.delete(q.t.runnerSessionMove).where(thisMove(q, runId, runnerId)));
}

/** The move of `runId` off `runnerId`, or null when none was asked or it landed elsewhere. */
export function* runnerSessionMoveSteps(
  q: Q,
  runId: string,
  runnerId: string,
): Steps<RunnerSessionMove | null> {
  const moveTable = q.t.runnerSessionMove;
  const row = yield* q.one(
    q.orm
      .select({ status: moveTable.status, reason: moveTable.reason })
      .from(moveTable)
      .where(thisMove(q, runId, runnerId)),
  );
  return (row as RunnerSessionMove | undefined) ?? null;
}

function thisMove(q: Q, runId: string, runnerId: string) {
  const moveTable = q.t.runnerSessionMove;
  return and(eq(moveTable.runId, runId), eq(moveTable.runnerId, runnerId));
}

export type SealedSessionSnapshot = {
  generation: number;
  runnerId: string;
  ownerUserId: string;
  agent: string;
  agentVersion: string;
  sessionId: string;
  commitSha: string;
  turn: number;
  sealedSize: number;
  sha256: string;
};

export function* latestSealedSnapshotSteps(
  q: Q,
  runId: string,
): Steps<SealedSessionSnapshot | null> {
  const { agentSessionSnapshot } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        generation: agentSessionSnapshot.generation,
        runnerId: agentSessionSnapshot.runnerId,
        ownerUserId: agentSessionSnapshot.ownerUserId,
        agent: agentSessionSnapshot.agent,
        agentVersion: agentSessionSnapshot.agentVersion,
        sessionId: agentSessionSnapshot.sessionId,
        commitSha: agentSessionSnapshot.commitSha,
        turn: agentSessionSnapshot.turn,
        sealedSize: agentSessionSnapshot.sealedSize,
        sha256: agentSessionSnapshot.sha256,
      })
      .from(agentSessionSnapshot)
      .where(and(eq(agentSessionSnapshot.runId, runId), eq(agentSessionSnapshot.status, "sealed")))
      .orderBy(desc(agentSessionSnapshot.generation))
      .limit(1),
  );
  return (row as SealedSessionSnapshot | undefined) ?? null;
}

export function* lastRunCommandAccountSteps(
  q: Q,
  runId: string,
  generation: number,
): Steps<{ accountId: string; named: number } | null> {
  const { runnerCommand, runnerCommandAccount } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ accountId: runnerCommandAccount.accountId, named: runnerCommandAccount.named })
      .from(runnerCommand)
      .innerJoin(runnerCommandAccount, eq(runnerCommandAccount.commandId, runnerCommand.id))
      .where(
        and(
          eq(runnerCommand.runId, runId),
          eq(runnerCommand.generation, generation),
          eq(runnerCommand.kind, "run"),
        ),
      )
      .orderBy(desc(runnerCommand.ordinal))
      .limit(1),
  );
  return row ?? null;
}

export function* currentRunnerAgentVersionSteps(
  q: Q,
  runnerId: string,
  agent: string,
): Steps<string | null> {
  const { runnerAgent } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ version: runnerAgent.version })
      .from(runnerAgent)
      .where(
        and(
          eq(runnerAgent.runnerId, runnerId),
          eq(runnerAgent.agent, agent),
          eq(runnerAgent.status, "current"),
        ),
      ),
  );
  return row?.version ?? null;
}

export function* isIssueVmTargetSteps(q: Q, id: string) {
  const r = q.t.runner;
  return (
    (yield* q.one(q.orm.select({ isolation: r.isolation }).from(r).where(eq(r.id, id))))
      ?.isolation === "issue_vm"
  );
}

// A later run command without an export invalidates even a sealed snapshot. Reviews and
// checks do not advance the implementer's session. Recheck on download after assignment.
export function* currentVmSessionSteps(
  q: Q,
  runId: string,
  generation: number,
  accountId: string | undefined,
  before?: number,
) {
  const { runnerCommand: c, runnerCommandAccount: a } = q.t;
  const command = yield* q.one(
    q.orm
      .select({
        generation: c.generation,
        accountId: a.accountId,
        named: a.named,
        at: a.recordedAt,
      })
      .from(c)
      .leftJoin(a, eq(a.commandId, c.id))
      .where(
        and(
          eq(c.runId, runId),
          eq(c.kind, "run"),
          before === undefined ? undefined : lt(c.generation, before),
        ),
      )
      .orderBy(desc(c.ordinal))
      .limit(1),
  );
  if (command?.generation !== generation) return false;
  if (!accountId) return !command.named;
  if (command.accountId !== accountId || !command.named || command.at === null) return false;
  const current = yield* agentCredentialCiphertextSteps(q, accountId);
  const replaced = yield* readSettingSteps(q, `opencode-sign-in:${accountId}`);
  return !!current?.ciphertext && Number(replaced) < command.at;
}
