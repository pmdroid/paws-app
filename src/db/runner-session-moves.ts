import { and, desc, eq } from "drizzle-orm";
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

export function* clearRunnerSessionMoveSteps(q: Q, runId: string, runnerId: string): Steps<void> {
  yield* q.exec(q.orm.delete(q.t.runnerSessionMove).where(thisMove(q, runId, runnerId)));
}

/** Forgets the move of `runId` off `runnerId`, as when the run ended before it moved. */
export async function clearRunnerSessionMove(
  store: Db,
  runId: string,
  runnerId: string,
): Promise<void> {
  await store.run((q) => clearRunnerSessionMoveSteps(q, runId, runnerId));
}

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

/** The move of `runId` off `runnerId`, or null when none was asked or it landed elsewhere. */
export async function runnerSessionMove(
  store: Db,
  runId: string,
  runnerId: string,
): Promise<RunnerSessionMove | null> {
  return store.run((q) => runnerSessionMoveSteps(q, runId, runnerId));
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

export async function latestSealedSnapshot(
  store: Db,
  runId: string,
): Promise<SealedSessionSnapshot | null> {
  return store.run((q) => latestSealedSnapshotSteps(q, runId));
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

export async function lastRunCommandAccount(
  store: Db,
  runId: string,
  generation: number,
): Promise<{ accountId: string; named: number } | null> {
  return store.run((q) => lastRunCommandAccountSteps(q, runId, generation));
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

export async function currentRunnerAgentVersion(
  store: Db,
  runnerId: string,
  agent: string,
): Promise<string | null> {
  return store.run((q) => currentRunnerAgentVersionSteps(q, runnerId, agent));
}

export type RunnerSlotMove = { runId: string; fromRunnerId: string; movedAt: number };

export function* runnerSlotMoveSteps(q: Q, itemId: string): Steps<RunnerSlotMove | null> {
  const { runnerSlotMove: move } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ runId: move.runId, fromRunnerId: move.fromRunnerId, movedAt: move.movedAt })
      .from(move)
      .where(eq(move.itemId, itemId)),
  );
  return row ?? null;
}

export function* saveRunnerSlotMoveSteps(
  q: Q,
  itemId: string,
  move: RunnerSlotMove | null,
): Steps<void> {
  const table = q.t.runnerSlotMove;
  yield* q.exec(
    move === null
      ? q.orm.delete(table).where(eq(table.itemId, itemId))
      : q.orm
          .insert(table)
          .values({ itemId, ...move })
          .onConflictDoUpdate({ target: table.itemId, set: move }),
  );
}

export function* slotMovedFromSteps(
  q: Q,
  itemId: string,
  runId: string,
  runnerId: string,
): Steps<boolean> {
  const move = yield* runnerSlotMoveSteps(q, itemId);
  return move !== null && move.runId === runId && move.fromRunnerId === runnerId;
}
