import { isTerminalWorkItemState } from "../core";
import {
  readItemDependencyTargetSteps,
  type Db,
  type ItemDependencyTarget,
  type Q,
  type Steps,
} from "../db";
import { itemOrderBlockersSteps } from "./item-order";

export type ReadinessPhase = "start" | "merge";
export type ReadinessHold = "cancelled" | "blocked" | "paused";

export function itemReadiness(
  store: Db,
  itemId: string,
  phase: ReadinessPhase,
): Promise<ReadinessHold | null> {
  return store.run(function* (q) {
    const item = yield* readItemDependencyTargetSteps(q, itemId);
    return item ? yield* itemReadinessSteps(q, item, phase) : "cancelled";
  });
}

export function* itemReadinessSteps(
  q: Q,
  item: ItemDependencyTarget,
  phase: ReadinessPhase,
): Steps<ReadinessHold | null> {
  if (item.cancelRequested) return "cancelled";
  const candidate =
    item.state === "queued" || (phase === "merge" && !isTerminalWorkItemState(item.state));
  return candidate && (yield* itemOrderBlockersSteps(q, item)).length === 0 ? null : "blocked";
}

export function* blockingIssuesSteps(q: Q, itemId: string): Steps<string[]> {
  const item = yield* readItemDependencyTargetSteps(q, itemId);
  return item ? (yield* itemOrderBlockersSteps(q, item)).map((blocker) => blocker.key) : [];
}
