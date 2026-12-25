import { COAUTHOR_REJECTION, IDENTITY_REJECTION, type TaskMode } from "../core";
import {
  activeCloseoutChecksSteps,
  attachSessionUpdatesSteps,
  dropUnsentSessionActivitySteps,
  getItemCandidateSteps,
  getItemPullRequestSteps,
  getOutboxSteps,
  getWorkItemSteps,
  lastOutboxSequenceSteps,
  recordLinearTurnSteps,
  type Db,
  type Job,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { startupProbeStartedSteps } from "../intake";
import { journalCaught } from "../journal";
import { FIRST_ACTIVITY_BODY, type AcceptedLinearEvent, type TrackerAdapter } from "../linear";
import type { MergeWait } from "../merge";
import type { ActivityOrigin } from "./activity";
import { fixRoundFinishedSteps, fixRoundNoticeSteps } from "./fix-round-notice";
import { activitySession, questionSession } from "./item-reads";
import { recordLinearSessionEventSteps } from "./linear-routing";
import { capacityWaitIn, readString } from "./runner-waits";
import { createLinearSessionProgress, linearSessionProgressSteps } from "./session-progress";
import type { StatusLines } from "./status-lines";

export type Deferred<T> = T | ((q: Q) => Steps<T>);

export type SessionActivityState = {
  readonly store: Db;
  readonly options: { readonly journal?: (line: string) => void };
  readonly tracker: () => TrackerAdapter | null;
  readonly activitySeqs: Map<string, Map<string, number>>;
  readonly statusLines: StatusLines;
  readonly now: () => number;
};

export function itemEntries<V>(
  byItem: Map<string, Map<string, V>>,
  itemId: string,
): Map<string, V> {
  const entries = byItem.get(itemId) ?? new Map<string, V>();
  byItem.set(itemId, entries);
  return entries;
}

export async function recordTurn(state: SessionActivityState, event: AcceptedLinearEvent) {
  if (!event.sessionId || event.body === null) return null;
  const sessionId = event.sessionId;
  const body = event.body;
  await state.store.transaction((q) => recordLinearSessionEventSteps(q, event, state.now()));
  return await state.store.transaction((q) =>
    recordLinearTurnSteps(q, {
      eventKey: event.dedupeKey,
      activityId: event.activityId,
      sessionId,
      actorId: "actorId" in event && typeof event.actorId === "string" ? event.actorId : null,
      body,
      payload: event.payload,
      createdAtMs:
        "activityCreatedAtMs" in event && typeof event.activityCreatedAtMs === "number"
          ? event.activityCreatedAtMs
          : event.updatedAtMs,
      now: state.now(),
    }),
  );
}

export async function startPost(state: SessionActivityState, id: number): Promise<void> {
  const row = await state.store.run((q) => getOutboxSteps(q, id));
  const orderingKey = row?.orderingKey;
  if (orderingKey == null) return;
  await state.store.transaction((q) => attachSessionUpdatesSteps(q, id, state.now()));
  await state.store.run((q) =>
    dropUnsentSessionActivitySteps(q, {
      orderingKey,
      body: FIRST_ACTIVITY_BODY,
      error: `Sent as outbox ${id}.`,
      now: state.now(),
    }),
  );
}

export async function announceFixRound(state: SessionActivityState, job: Job): Promise<void> {
  await state.store
    .transaction((q) => fixRoundNoticeSteps(q, job, state.now()))
    .catch((error: unknown) =>
      journalCaught(error, "orchestrator.announceFixRound", null, undefined, state.options.journal),
    );
}

export async function finishFixRound(state: SessionActivityState, job: Job): Promise<void> {
  const itemId = readString(job.payload, "itemId");
  const item = itemId ? await state.store.run((q) => getWorkItemSteps(q, itemId)) : null;
  if (!item || ["queued", "running", "recovering"].includes(item.state)) return;
  await state.store
    .transaction((q) => fixRoundFinishedSteps(q, job, state.now()))
    .catch((error: unknown) =>
      journalCaught(error, "orchestrator.finishFixRound", itemId, undefined, state.options.journal),
    );
}

export function probeStarted(state: SessionActivityState, itemId: string): void {
  void state.store
    .transaction((q) => startupProbeStartedSteps(q, itemId))
    .catch((error: unknown) => journalCaught(error, "orchestrator.probeStarted", itemId));
}

export function workMark(state: SessionActivityState, itemId: string): Promise<string[]> {
  return state.store.run(function* (q) {
    const candidate = yield* getItemCandidateSteps(q, itemId);
    const item = yield* getWorkItemSteps(q, itemId);
    return [candidate?.sha, item?.checkpoint?.baseSha, item?.checkpoint?.wipCommit].filter(
      (sha) => sha !== undefined,
    );
  });
}

export async function startupFailure(
  state: SessionActivityState,
  itemId: string,
  error: unknown,
  workBefore?: string[],
) {
  if (typeof error !== "object" || error === null || capacityWaitIn(error)) return false;
  const message = error instanceof Error ? error.message : "";
  if (message.includes(IDENTITY_REJECTION) || message.includes(COAUTHOR_REJECTION)) return false;
  return (
    workBefore === undefined ||
    (await workMark(state, itemId)).every((sha) => workBefore.includes(sha))
  );
}

export async function sessionProgress(
  state: SessionActivityState,
  item: WorkItemRecord,
  mode: TaskMode = "code",
) {
  const sessionId = questionSession(item);
  if (activitySession(item) !== null && !state.tracker()?.updateSession) return null;
  return sessionId === null
    ? null
    : await createLinearSessionProgress(
        state.store,
        sessionId,
        item.key,
        () => state.now(),
        mode,
        item.id,
      );
}

export function* sessionProgressSteps(
  state: Pick<SessionActivityState, "tracker" | "now">,
  q: Q,
  item: WorkItemRecord,
  mode: TaskMode = "code",
) {
  const sessionId = questionSession(item);
  if (activitySession(item) !== null && !state.tracker()?.updateSession) return null;
  return sessionId === null
    ? null
    : yield* linearSessionProgressSteps(q, sessionId, item.key, () => state.now(), mode, item.id);
}

export function activityKey(
  state: SessionActivityState,
  itemId: string,
  prefix: string,
  origin?: ActivityOrigin,
): Deferred<string> {
  if (origin)
    return `${prefix}:${origin.runId}:${origin.generation}:${origin.sequence}:${origin.part}`;
  return (q) => activitySequenceSteps(state, q, itemId, prefix);
}

export function* activitySequenceSteps(
  state: SessionActivityState,
  q: Q,
  itemId: string,
  prefix: string,
): Steps<string> {
  const sequences = itemEntries(state.activitySeqs, itemId);
  const next = (sequences.get(prefix) ?? (yield* lastOutboxSequenceSteps(q, `${prefix}:`))) + 1;
  sequences.set(prefix, next);
  return `${prefix}:${next}`;
}

export async function noteCloseoutWait(
  state: SessionActivityState,
  itemId: string,
  head: string,
  open: () => boolean,
): Promise<void> {
  try {
    if (!open()) return;
    const checks = await state.store.run((q) => activeCloseoutChecksSteps(q, itemId));
    const steps = checks.filter((check) => check.state === "running").map((check) => check.id);
    if (open()) state.statusLines.note(itemId, { phase: "closeout", head, steps });
  } catch (error) {
    journalCaught(error, "orchestrator.noteCloseoutWait", itemId, undefined, state.options.journal);
  }
}

export async function noteMergeWait(
  state: SessionActivityState,
  itemId: string,
  wait: MergeWait | undefined,
): Promise<void> {
  try {
    const pull =
      wait?.reason === "ci" && wait.head
        ? await state.store.run((q) => getItemPullRequestSteps(q, itemId))
        : null;
    state.statusLines.note(
      itemId,
      pull && wait?.head
        ? { phase: "merge", head: wait.head, pullNumber: pull.pullNumber, message: wait.message }
        : null,
    );
  } catch (error) {
    journalCaught(error, "orchestrator.noteMergeWait", itemId, undefined, state.options.journal);
  }
}
