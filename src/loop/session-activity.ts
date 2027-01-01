import { COAUTHOR_REJECTION, IDENTITY_REJECTION } from "../core";
import {
  attachSessionUpdatesSteps,
  dropUnsentSessionActivitySteps,
  getItemCandidateSteps,
  getOutboxSteps,
  getWorkItemSteps,
  lastPostSequenceSteps,
  type Db,
  type Job,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { startupProbeStartedSteps } from "../intake";
import { journalCaught } from "../journal";
import type { ActivityOrigin } from "./activity";
import { fixRoundFinishedSteps, fixRoundNoticeSteps } from "./fix-round-notice";
import { questionSession } from "./item-reads";
import { capacityWaitIn, readString } from "./runner-waits";
import { createLinearSessionProgress, linearSessionProgressSteps } from "./session-progress";

/* Why: A key only stops a second save. A post that is counted names its series beside it. */
export type PostKey = string | { key: string; series: { name: string; number: number } };

export type Deferred<T> = T | ((q: Q) => Steps<T>);

export type SessionActivityState = {
  readonly store: Db;
  readonly options: { readonly journal?: (line: string) => void };
  readonly activitySeqs: Map<string, Map<string, number>>;
  readonly now: () => number;
};

function itemEntries<V>(byItem: Map<string, Map<string, V>>, itemId: string): Map<string, V> {
  const entries = byItem.get(itemId) ?? new Map<string, V>();
  byItem.set(itemId, entries);
  return entries;
}

export async function startPost(state: SessionActivityState, id: number): Promise<void> {
  const row = await state.store.run((q) => getOutboxSteps(q, id));
  const orderingKey = row?.orderingKey;
  if (orderingKey == null) return;
  await state.store.transaction((q) => attachSessionUpdatesSteps(q, id, state.now()));
  await state.store.run((q) =>
    dropUnsentSessionActivitySteps(q, {
      orderingKey,
      body: "Picked up this issue.",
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

export async function sessionProgress(state: SessionActivityState, item: WorkItemRecord) {
  const sessionId = questionSession(item);
  return await createLinearSessionProgress(
    state.store,
    sessionId,
    item.key,
    () => state.now(),
    item.id,
  );
}

export function* sessionProgressSteps(
  state: Pick<SessionActivityState, "now">,
  q: Q,
  item: WorkItemRecord,
) {
  const sessionId = questionSession(item);
  return yield* linearSessionProgressSteps(q, sessionId, item.key, () => state.now(), item.id);
}

export function activityKey(
  state: SessionActivityState,
  itemId: string,
  prefix: string,
  origin?: ActivityOrigin,
): Deferred<PostKey> {
  if (origin)
    return `${prefix}:${origin.runId}:${origin.generation}:${origin.sequence}:${origin.part}`;
  return (q) => activitySequenceSteps(state, q, itemId, prefix);
}

export function* activitySequenceSteps(
  state: SessionActivityState,
  q: Q,
  itemId: string,
  prefix: string,
): Steps<PostKey> {
  const sequences = itemEntries(state.activitySeqs, itemId);
  const next = (sequences.get(prefix) ?? (yield* lastPostSequenceSteps(q, itemId, prefix))) + 1;
  sequences.set(prefix, next);
  return { key: `${prefix}:${next}`, series: { name: prefix, number: next } };
}
