import { readItemDependencyTargetSteps, type Db, type Q, type Steps } from "../db";
import { itemReadinessSteps, type ReadinessHold, type ReadinessPhase } from "../intake";

export type HeldReason = "missing" | "project" | "workspace" | ReadinessHold;
export type Admission = { ok: true } | { ok: false; held: HeldReason };
export type ItemAdmission = {
  canDispatchDelegation: (delegationId: string) => boolean;
  canStart: (itemId: string) => Promise<Admission>;
  canMerge: (itemId: string) => Promise<Admission>;
  steps: {
    canStart: (q: Q, itemId: string) => Steps<Admission>;
    canMerge: (q: Q, itemId: string) => Steps<Admission>;
  };
};

export function createAdmission(input: {
  db: Db;
  authority?: (delegationId: string) => boolean;
  workspace?: boolean;
}): ItemAdmission {
  const store = input.db;
  const dispatchable = (delegationId: string) => input.authority?.(delegationId) !== false;
  function* decide(q: Q, itemId: string, phase: ReadinessPhase): Steps<Admission> {
    const item = yield* readItemDependencyTargetSteps(q, itemId);
    const held =
      item === null
        ? "missing"
        : dispatchable(item.delegationId)
          ? yield* itemReadinessSteps(q, item, phase)
          : "project";
    return held === null ? { ok: true } : { ok: false, held };
  }
  function* canMerge(q: Q, itemId: string): Steps<Admission> {
    return yield* decide(q, itemId, "merge");
  }
  function* canStart(q: Q, itemId: string): Steps<Admission> {
    return input.workspace === false
      ? { ok: false, held: "workspace" }
      : yield* decide(q, itemId, "start");
  }
  return {
    canDispatchDelegation: dispatchable,
    canStart: (itemId) => store.run((q) => canStart(q, itemId)),
    canMerge: (itemId) => store.run((q) => canMerge(q, itemId)),
    steps: { canStart, canMerge },
  };
}
