import { isAt } from "../core";
import {
  emitJobReady,
  getWorkItemSteps,
  leaveMergeQueueSteps,
  mergeQueuePositionSteps,
  wakeMergesBehindSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { flowHoldSteps, holdFlowSteps } from "../issue-flows";
import { acceptedCommitSteps } from "./accepted";
import { observeHeldCi, waitConflict, type MergeContext, type MergePull } from "./orders";
import type { MergeStep } from "./step";
import type { FlowGate, MergeWait } from "./wait";

/* Invariant: The workflow of the issue doesn't let this commit go on yet. */
export class FlowHolds extends Error {
  override readonly name = "FlowHolds";
  constructor(
    readonly gate: FlowGate,
    message: string,
  ) {
    super(message);
  }
}

/* Invariant: Closeout took its yes for this commit back while Paws worked with it, or accepted another one. */
export class CommitMoved extends Error {
  override readonly name = "CommitMoved";
  constructor(readonly gate: FlowGate) {
    super(`Closeout doesn't accept ${gate.head.slice(0, 7)} any more.`);
  }
}

/* Security: Runs in the transaction that starts an act outside and keeps the work locked, so no new commit and no answer comes
 * in between. What Paws read about the commit before can be old by now.
 */
export const mayGoOn = (itemId: string, gate: FlowGate) =>
  function* (q: Q): Steps<void> {
    const hold = yield* flowHoldSteps(q, itemId, gate.at, gate.head);
    if (hold) throw new FlowHolds(gate, hold.message);
    const item = yield* getWorkItemSteps(q, itemId, true);
    if (!isAt(item, "delivery") || !(yield* acceptedCommitSteps(q, itemId, gate.head)))
      throw new CommitMoved(gate);
  };

export const flowHolds = (store: Db, itemId: string, head: string | null) =>
  store.transaction(function* (q) {
    return head !== null && (yield* flowHoldSteps(q, itemId, "merge", head)) !== null;
  });

/* Invariant: Null when the workflow lets this commit go on. Work that it holds must not keep the others of its repository
 * waiting.
 */
export async function flowWait(
  { store, item, caps }: MergeContext,
  gate: FlowGate,
): Promise<MergeWait | null> {
  const hold = await store.transaction(function* (q) {
    const found = yield* flowHoldSteps(q, item.id, gate.at, gate.head);
    if (!found) return null;
    yield* holdFlowSteps(q, found, gate.head, caps.now());
    const queued = (yield* mergeQueuePositionSteps(q, item.id)) !== null;
    yield* leaveMergeQueueSteps(q, item.id);
    if (queued) yield* wakeMergesBehindSteps(q, caps.now());
    return found;
  });
  if (!hold) return null;
  emitJobReady(store);
  return { reason: "flow", queued: true, flow: gate, line: hold.message, head: gate.head };
}

/* Why: While somebody thinks about an open pull request, a conflict and a red CI still go to the agent. */
export async function flowMergeWait(
  merge: MergeContext,
  { pull, head }: Pick<MergePull, "pull" | "head">,
): Promise<MergeStep | null> {
  const wait = await flowWait(merge, { at: "merge", head });
  if (!wait) return null;
  const conflict = await waitConflict(merge, pull.number, { for: "its workflow" });
  if (await merge.caps.stopped()) return { kind: "obsolete" };
  if (conflict) return conflict;
  await observeHeldCi(merge, { ...pull, head });
  return (await merge.caps.stopped()) ? { kind: "obsolete" } : { kind: "wait", ...wait };
}
