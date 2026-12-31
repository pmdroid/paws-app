import { and, asc, desc, eq, inArray, isNotNull, isNull, notExists, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { type Checkpoint, type GitCommitPolicy, type RunKind, type RunStatus } from "../core";
import type { Q, Steps, Db } from "./db";
import { stopExecutionSteps } from "./executions";
import { jsonText } from "./json-text";
import { publicationHoldsRunSteps } from "./runner-backend-reads";
import { closeRunnerTurnWaitsForRunSteps } from "./runner-turn-waits";
import { endTurnSteps, lockOpenTurnSteps } from "./turn-executions";

export type StoredRun = {
  id: string;
  itemId: string;
  kind: RunKind;
  agent: string;
  status: RunStatus;
  checkpoint: Checkpoint | null;
  freshSession: boolean;
  createdAt: number;
  updatedAt: number;
};

type RunInput = {
  id?: string;
  itemId: string;
  now: number;
  kind?: RunKind;
  agent?: string;
  status?: RunStatus;
  checkpoint?: Checkpoint | null;
  freshSession?: boolean;
  ownerInstance?: string | null;
};

export function* insertRunSteps(q: Q, input: RunInput): Steps<StoredRun> {
  const id = input.id ?? randomUUID();
  const checkpoint = input.checkpoint ?? null;
  yield* q.exec(
    q.orm.insert(q.t.run).values({
      id,
      itemId: input.itemId,
      kind: input.kind ?? "implement",
      agent: input.agent ?? "cursor",
      status: input.status ?? "active",
      checkpoint,
      freshSession: input.freshSession === true ? 1 : 0,
      createdAt: input.now,
      updatedAt: input.now,
      ownerInstance: input.ownerInstance ?? null,
    }),
  );
  const stored = yield* getRunSteps(q, id);
  if (stored === null) throw new Error("insertRun did not store a row");
  return stored;
}

export async function insertRun(store: Db, input: RunInput): Promise<StoredRun> {
  return store.run((q) => insertRunSteps(q, input));
}

export function* getRunSteps(q: Q, id: string): Steps<StoredRun | null> {
  const row = yield* q.one(q.orm.select().from(q.t.run).where(eq(q.t.run.id, id)));
  return row === undefined ? null : mapRun(q, row);
}

export async function getRun(store: Db, id: string): Promise<StoredRun | null> {
  return store.run((q) => getRunSteps(q, id));
}

export function* listRunsSteps(q: Q, itemId?: string): Steps<StoredRun[]> {
  const { run: runTable } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(runTable)
      .where(itemId === undefined ? undefined : eq(runTable.itemId, itemId))
      .orderBy(asc(runTable.createdAt), asc(runTable.id)),
  );
  return rows.map((row) => mapRun(q, row));
}

/* Why: The commands of a check are part of its Closeout, not attempts that a person started. */
export function* listRunsForItemsSteps(q: Q, itemIds: readonly string[]): Steps<StoredRun[]> {
  if (itemIds.length === 0) return [];
  const { run: runTable, runnerWork, workExecution } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(runTable)
      .where(
        and(
          inArray(runTable.itemId, [...itemIds]),
          notExists(
            q.orm
              .select({ id: workExecution.executionId })
              .from(runnerWork)
              .innerJoin(workExecution, eq(workExecution.executionId, runnerWork.executionId))
              .where(and(eq(runnerWork.runId, runTable.id), eq(workExecution.purpose, "check"))),
          ),
        ),
      )
      .orderBy(asc(runTable.createdAt), asc(runTable.id)),
  );
  return rows.map((row) => mapRun(q, row));
}

export async function listRuns(store: Db, itemId?: string): Promise<StoredRun[]> {
  return store.run((q) => listRunsSteps(q, itemId));
}

export function* runOwnerSteps(q: Q, runId: string): Steps<string | null> {
  const { run: runTable } = q.t;
  const row = yield* q.one(
    q.orm.select({ owner: runTable.ownerInstance }).from(runTable).where(eq(runTable.id, runId)),
  );
  return row?.owner ?? null;
}

export async function runOwner(store: Db, runId: string): Promise<string | null> {
  return store.run((q) => runOwnerSteps(q, runId));
}

export function* claimRunSteps(q: Q, runId: string, ownerInstance: string): Steps<void> {
  const { run: runTable } = q.t;
  yield* q.exec(q.orm.update(runTable).set({ ownerInstance }).where(eq(runTable.id, runId)));
}

export function* claimRunFromSteps(
  q: Q,
  runId: string,
  observed: string | null,
  ownerInstance: string,
): Steps<boolean> {
  const { run: runTable } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(runTable)
      .set({ ownerInstance })
      .where(
        and(
          eq(runTable.id, runId),
          observed === null ? isNull(runTable.ownerInstance) : eq(runTable.ownerInstance, observed),
        ),
      )
      .returning({ id: runTable.id }),
  );
  return rows.length > 0;
}

export async function claimRun(store: Db, runId: string, ownerInstance: string): Promise<void> {
  await store.run((q) => claimRunSteps(q, runId, ownerInstance));
}

function* saveRunStatusSteps(q: Q, id: string, status: RunStatus, now: number): Steps<void> {
  yield* q.exec(q.orm.update(q.t.run).set({ status, updatedAt: now }).where(eq(q.t.run.id, id)));
}

export function* markRunSteps(q: Q, id: string, status: RunStatus, now: number): Steps<void> {
  if (status !== "ended" && status !== "lost") return yield* saveRunStatusSteps(q, id, status, now);
  /* Invariant: The turn of a run that is over is over too, or saves its work until its own short limit. It stays open
   * only while Paws still brings the commit of a gone runner to the host, since that becomes its answer.
   */
  const turn = yield* lockOpenTurnSteps(q, id);
  yield* saveRunStatusSteps(q, id, status, now);
  if (!turn || (yield* publicationHoldsRunSteps(q, id, now))) return;
  yield* closeRunnerTurnWaitsForRunSteps(q, id, `Run ${status}`, now);
  yield* stopExecutionSteps(q, turn.id, `Its run is ${status}.`, now);
}

export async function markRun(
  store: Db,
  id: string,
  status: RunStatus,
  now: number,
): Promise<void> {
  await store.run((q) => markRunSteps(q, id, status, now));
}

export function* releaseRunCapacitySteps(q: Q, runId: string, now: number): Steps<void> {
  const { runnerWork, runnerWorkGrant } = q.t;
  const turn = yield* lockOpenTurnSteps(q, runId);
  yield* q.exec(
    q.orm
      .update(runnerWork)
      .set({ endedAt: now })
      .where(and(eq(runnerWork.runId, runId), isNull(runnerWork.endedAt))),
  );
  yield* closeRunnerTurnWaitsForRunSteps(q, runId, "Run capacity released", now);
  yield* q.exec(q.orm.delete(runnerWorkGrant).where(eq(runnerWorkGrant.runId, runId)));
  yield* endTurnSteps(q, turn, { cancelled: "Paws released the runner." }, now);
  const stored = yield* getRunSteps(q, runId);
  if (stored && (stored.status === "active" || stored.status === "provisioning"))
    yield* markRunSteps(q, runId, "ended", now);
}

export async function releaseRunCapacity(store: Db, runId: string, now: number): Promise<void> {
  await store.run((q) => releaseRunCapacitySteps(q, runId, now));
}

export function* saveRunResultSteps(
  q: Q,
  id: string,
  resultBody: string,
  now: number,
): Steps<void> {
  const stored = yield* getRunSteps(q, id);
  if (stored === null) throw new Error(`run ${id} not found`);
  const checkpoint = { ...(stored.checkpoint ?? { phase: "running" }), resultBody };
  yield* q.exec(
    q.orm.update(q.t.run).set({ checkpoint, updatedAt: now }).where(eq(q.t.run.id, id)),
  );
}

export async function saveRunResult(
  store: Db,
  id: string,
  resultBody: string,
  now: number,
): Promise<void> {
  await store.run((q) => saveRunResultSteps(q, id, resultBody, now));
}

function mapRun(q: Q, row: typeof q.t.run.$inferSelect): StoredRun {
  return {
    id: row.id,
    itemId: row.itemId,
    kind: row.kind as RunKind,
    agent: row.agent,
    status: row.status as RunStatus,
    checkpoint: row.checkpoint as Checkpoint | null,
    freshSession: row.freshSession === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function* saveRunCommitPolicySteps(q: Q, id: string, policy: GitCommitPolicy): Steps<void> {
  const stored = yield* getRunSteps(q, id);
  if (!stored) throw new Error("Attribution run is missing");
  if (stored.checkpoint?.commitPolicy && !Bun.deepEquals(stored.checkpoint.commitPolicy, policy))
    throw new Error("Run attribution snapshot cannot change");
  yield* saveCheckpointSteps(q, id, {
    ...(stored.checkpoint ?? { phase: "running" }),
    commitPolicy: policy,
  });
}

export async function saveRunCommitPolicy(
  store: Db,
  id: string,
  policy: GitCommitPolicy,
): Promise<void> {
  await store.run((q) => saveRunCommitPolicySteps(q, id, policy));
}

function* saveCheckpointSteps(q: Q, id: string, checkpoint: Checkpoint): Steps<void> {
  yield* q.exec(q.orm.update(q.t.run).set({ checkpoint }).where(eq(q.t.run.id, id)));
}

export function* getRunCheckoutSteps(q: Q, id: string): Steps<NonNullable<Checkpoint["checkout"]>> {
  const stored = yield* getRunSteps(q, id);
  return stored?.checkpoint?.checkout ?? { agent: [], checks: [] };
}

export function* getItemRunCommitPolicySteps(
  q: Q,
  itemId: string,
): Steps<GitCommitPolicy | undefined> {
  const runs = yield* listRunsSteps(q, itemId);
  return runs.toReversed().find((stored) => stored.checkpoint?.commitPolicy)?.checkpoint
    ?.commitPolicy;
}

export async function getItemRunCommitPolicy(
  store: Db,
  itemId: string,
): Promise<GitCommitPolicy | undefined> {
  return store.run((q) => getItemRunCommitPolicySteps(q, itemId));
}

export function* loseActiveItemRunsSteps(q: Q, itemId: string, now: number) {
  const { run } = q.t;
  const open = yield* q.all(
    q.orm
      .select({ id: run.id })
      .from(run)
      .where(and(eq(run.itemId, itemId), inArray(run.status, ["active", "provisioning"]))),
  );
  for (const { id } of open) yield* markRunSteps(q, id, "lost", now);
}

export type AnsweredRunQuestion = {
  id: string;
  itemId: string;
  body: string;
  options: string | null;
  answer: string;
};

export function* latestRunningAnswerSteps(q: Q, runId: string): Steps<AnsweredRunQuestion | null> {
  const { question, workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        id: question.id,
        itemId: question.itemId,
        body: question.body,
        options: jsonText(question.options),
        answer: question.answer,
      })
      .from(question)
      .innerJoin(workItem, eq(workItem.id, question.itemId))
      .where(
        and(
          eq(question.runId, runId),
          eq(question.status, "answered"),
          isNull(question.cancelledAt),
          isNotNull(question.answer),
          eq(workItem.state, "running"),
        ),
      )
      .orderBy(desc(question.answeredAt), desc(question.id))
      .limit(1),
  );
  return row ? { ...row, options: row.options as string | null, answer: row.answer! } : null;
}

export function* latestRunUpdateSteps(q: Q, itemIds: readonly string[]) {
  const { run } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ at: sql`MAX(${run.updatedAt})`.mapWith(Number) })
      .from(run)
      .where(inArray(run.itemId, [...itemIds])),
  );
  return row?.at ?? null;
}

export type ConsecutiveHangs = { count: number; runIds: string[]; runnerId: string | null };

export function* consecutiveHangsSteps(q: Q, itemId: string): Steps<ConsecutiveHangs> {
  const hung: ConsecutiveHangs = { count: 0, runIds: [], runnerId: null };
  for (const stored of (yield* listRunsSteps(q, itemId)).toReversed()) {
    if (stored.checkpoint?.resultBody !== undefined) break;
    const hangs = stored.checkpoint?.hangs ?? [];
    if (hangs.length === 0) continue;
    hung.count += hangs.length;
    hung.runIds.unshift(stored.id);
    hung.runnerId ??= hangs.at(-1)!.runnerId;
  }
  return hung;
}

export function* recordRunHangSteps(
  q: Q,
  runId: string,
  runnerId: string,
  at: number,
): Steps<ConsecutiveHangs | null> {
  const stored = yield* getRunSteps(q, runId);
  if (!stored) return null;
  const checkpoint = stored.checkpoint ?? { phase: "running" };
  yield* saveCheckpointSteps(q, runId, {
    ...checkpoint,
    hangs: [...(checkpoint.hangs ?? []), { runnerId, at }],
  });
  return yield* consecutiveHangsSteps(q, stored.itemId);
}
