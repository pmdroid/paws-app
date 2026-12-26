import { eq, inArray } from "drizzle-orm";
import { isResponseTaskMode, type TaskMode } from "../core";
import { type Q, type Db, type Steps } from "./db";
import { workItemTask } from "./schema-pg";
import { applyWorkItemEventSteps, cancelAdvancingJobsSteps, getWorkItemSteps } from "./items";
import { enqueueOutboxOnceSteps } from "./outbox";
import { markRunSteps } from "./runs";
import { artifactPublicationReadySteps, listArtifactsSteps } from "./artifacts";
import { getLinearSessionGenerationSteps } from "./linear-sessions";
import { enqueueIssueStatusSteps } from "./linear-delegation";
import { recordSessionActivitySteps } from "./session-activity";
import { workItemFilesSteps } from "./work-item-files";

type TaskRow = typeof workItemTask.$inferSelect;

export type SavedTask = { mode: TaskMode };

function* taskColumnSteps<K extends "mode" | "generation" | "repositoryContext">(
  q: Q,
  itemId: string,
  column: K,
) {
  const { workItemTask: task } = q.t;
  const row = yield* q.one(
    q.orm.select({ value: task[column] }).from(task).where(eq(task.itemId, itemId)),
  );
  return row?.value as TaskRow[K] | undefined;
}

export function* getTaskModeSteps(q: Q, itemId: string) {
  return ((yield* taskColumnSteps(q, itemId, "mode")) as TaskMode | undefined) ?? null;
}

export function* getTaskSteps(q: Q, itemId: string) {
  const { workItemTask: task } = q.t;
  const row = yield* q.one(
    q.orm.select({ mode: task.mode }).from(task).where(eq(task.itemId, itemId)),
  );
  return (row ?? null) as SavedTask | null;
}

export function* getTaskModesSteps(q: Q, itemIds: readonly string[]) {
  const { workItemTask: task } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ itemId: task.itemId, mode: task.mode })
      .from(task)
      .where(inArray(task.itemId, [...itemIds])),
  );
  return new Map(rows.map((row) => [row.itemId, row.mode as TaskMode]));
}

export async function getTaskMode(store: Db, itemId: string): Promise<TaskMode | null> {
  return store.run((q) => getTaskModeSteps(q, itemId));
}

export function* saveTaskModeSteps(
  q: Q,
  itemId: string,
  mode: TaskMode,
  generation = 0,
  repository = false,
) {
  yield* q.exec(
    q.orm
      .insert(q.t.workItemTask)
      .values({ itemId, mode, generation, repositoryContext: repository ? 1 : 0 })
      .onConflictDoNothing(),
  );
  const saved = yield* getTaskModeSteps(q, itemId);
  if (saved !== mode) throw new Error("Task mode already selected");
  return saved;
}

export async function saveTaskMode(
  store: Db,
  itemId: string,
  mode: TaskMode,
  generation = 0,
  repository = false,
): Promise<TaskMode> {
  return store.transaction((q) => saveTaskModeSteps(q, itemId, mode, generation, repository));
}

export function* taskRequiresRepositorySteps(q: Q, itemId: string) {
  return (yield* taskColumnSteps(q, itemId, "repositoryContext")) === 1;
}

export function* taskNeedsNoRepositorySteps(q: Q, itemId: string) {
  return (
    isResponseTaskMode(yield* getTaskModeSteps(q, itemId)) &&
    !(yield* taskRequiresRepositorySteps(q, itemId))
  );
}

export function* getTaskModeGenerationSteps(q: Q, itemId: string) {
  return (yield* taskColumnSteps(q, itemId, "generation")) ?? 0;
}

export function* selectTaskModeForTurnSteps(
  q: Q,
  itemId: string,
  mode: TaskMode,
  generation: number,
  repository = false,
) {
  const item = yield* getWorkItemSteps(q, itemId);
  if (
    !item?.sessionKey ||
    item.state !== "running" ||
    item.cancelRequested ||
    (yield* getLinearSessionGenerationSteps(q, item.sessionKey)) !== generation
  )
    throw new Error("The task changed before its requested outcome could be saved");
  const saved = yield* getTaskModeSteps(q, itemId);
  if (saved === null) throw new Error("Task mode has not been selected");
  if (saved === "code") return saved;
  if ((yield* getTaskModeGenerationSteps(q, itemId)) >= generation)
    throw new Error("Task outcome changes require a newer accepted turn");
  const { workItemTask: task } = q.t;
  yield* q.exec(
    q.orm
      .update(task)
      .set({ mode, generation, repositoryContext: repository ? 1 : 0, response: null })
      .where(eq(task.itemId, itemId)),
  );
  return mode;
}

export type ResultFinish = { runId?: string; announce?: (q: Q) => Steps<void> };

export function* completeAnswerTaskSteps(
  q: Q,
  itemId: string,
  response: string,
  now = Date.now(),
  finish: ResultFinish = {},
) {
  yield* completeResultTaskSteps(q, itemId, response, "answer", now, finish);
}

export async function completeAnswerTask(
  store: Db,
  itemId: string,
  response: string,
  now = Date.now(),
  finish: ResultFinish = {},
): Promise<void> {
  await store.transaction((q) => completeAnswerTaskSteps(q, itemId, response, now, finish));
}

/* Invariant: Ends a plan for work with no source with its response on the Paws session. A plan from Linear ends at its proposal instead, which asks before filing anything. */
export function* completePlanResponseTaskSteps(
  q: Q,
  itemId: string,
  response: string,
  now = Date.now(),
  finish: ResultFinish = {},
) {
  yield* completeResultTaskSteps(q, itemId, response, "plan", now, finish);
}

export function* completeArtifactTaskSteps(
  q: Q,
  itemId: string,
  response: string,
  now = Date.now(),
  finish: ResultFinish = {},
) {
  const item = yield* getWorkItemSteps(q, itemId);
  if (item && pawsOnlyItem(item)) {
    if ((yield* workItemFilesSteps(q, itemId, "output")).length === 0)
      throw new Error("File work is finished only once the agent has published a file");
  } else if (
    !(yield* artifactPublicationReadySteps(q, itemId)) ||
    !(yield* listArtifactsSteps(q, itemId)).some((artifact) => artifact.state === "uploaded")
  )
    throw new Error("Artifact completion requires a successfully uploaded deliverable");
  yield* completeResultTaskSteps(q, itemId, response, "artifact", now, finish);
}

const pawsOnlyItem = (item: { linearIssueId: string | null; sessionKey: string | null }) =>
  item.linearIssueId === null && item.sessionKey === null;

function* completeResultTaskSteps(
  q: Q,
  itemId: string,
  response: string,
  mode: "answer" | "artifact" | "plan",
  now: number,
  finish: ResultFinish,
) {
  if (!response.trim()) throw new Error("Answer completion requires a prepared response");
  const item = yield* getWorkItemSteps(q, itemId);
  if (
    !item ||
    item.state !== "running" ||
    item.cancelRequested ||
    (finish.runId !== undefined && item.currentRunId !== finish.runId)
  )
    throw new Error("Task is no longer running");
  if ((yield* getTaskModeSteps(q, itemId)) !== mode)
    throw new Error(`Only ${mode} tasks complete at this response boundary`);
  const pawsOnly = pawsOnlyItem(item);
  if (!item.sessionKey && !pawsOnly) throw new Error("Answer task has no session");
  if (mode === "plan" && !pawsOnly)
    throw new Error("Only work with no source completes a plan at this response boundary");
  const { workItemTask: task } = q.t;
  yield* q.exec(q.orm.update(task).set({ response }).where(eq(task.itemId, itemId)));
  yield* applyWorkItemEventSteps(
    q,
    itemId,
    mode === "artifact" ? "artifact_completed" : "answer_completed",
  );
  if (item.currentRunId) yield* markRunSteps(q, item.currentRunId, "ended", now);
  yield* cancelAdvancingJobsSteps(q, itemId, `${mode}_completed`, now);
  if (item.sessionKey)
    yield* enqueueOutboxOnceSteps(q, {
      target: "linear",
      op: "activity",
      orderingKey: item.sessionKey,
      idempotencyKey: `${mode}-completed:${itemId}`,
      payload: { sessionId: item.sessionKey, itemId, kind: "response", body: response },
      now,
    });
  else
    yield* recordSessionActivitySteps(q, {
      sessionId: item.sessionId,
      itemId,
      kind: "response",
      body: response,
      sourceKey: `${mode}-completed:${itemId}`,
      now,
    });
  if (mode === "artifact")
    yield* enqueueIssueStatusSteps(q, (yield* getWorkItemSteps(q, itemId))!, "completed", now);
  if (finish.announce) yield* finish.announce(q);
}
