import {
  emitJobReady,
  leaveMergeQueueSteps,
  mergeQueuePositionSteps,
  wakeMergesBehindSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { flowHoldSteps, holdFlowSteps } from "../issue-flows";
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

/* Security: Runs in the transaction that starts an act outside, so no new commit and no answer comes in between. */
export const flowStays = (itemId: string, gate: FlowGate) =>
  function* (q: Q): Steps<void> {
    const hold = yield* flowHoldSteps(q, itemId, gate.at, gate.head);
    if (hold) throw new FlowHolds(gate, hold.message);
  };

export const flowHolds = (store: Db, itemId: string, head: string | null) =>
  store.transaction(function* (q) {
    return head !== null && (yield* flowHoldSteps(q, itemId, "pull", head)) !== null;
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
  const { message } = hold;
  return { ...{ reason: "flow", queued: true, flow: gate }, message, head: gate.head };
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
