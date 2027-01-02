import { COAUTHOR_REJECTION, IDENTITY_REJECTION } from "../core";
import {
  getItemCandidateSteps,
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
import { createLinearSessionProgress } from "./session-progress";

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

export function sessionProgress(state: SessionActivityState, item: WorkItemRecord) {
  return createLinearSessionProgress(state.store, questionSession(item), item.key);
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
  const next =
    (sequences.get(prefix) ?? (yield* lastPostSequenceSteps(q, itemId, `${prefix}:`))) + 1;
  sequences.set(prefix, next);
  return `${prefix}:${next}`;
}
