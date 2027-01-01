import type { OutsideStatuses } from "../db";
import { FLOW_RULES } from "../issue-flows";
import { itemIssueVmPhasesSteps } from "../issue-vm";
import {
  itemLeavingStatusesSteps,
  outsideOf,
  type LeavingReads,
  type OutsideStatus,
} from "../item-phase";

/* Security: The words of the runs are read here, and `outsideOf` writes each field that leaves. */
export function createOutsideStatuses(
  says: Pick<LeavingReads, "words" | "codeHost">,
): OutsideStatuses<OutsideStatus> {
  const reads: LeavingReads = { ...says, flows: FLOW_RULES, vms: itemIssueVmPhasesSteps };
  return function* (q, asks, now) {
    const found = yield* itemLeavingStatusesSteps(q, [...asks.keys()], now, reads);
    return new Map([...found].map(([id, status]) => [id, outsideOf(status, asks.get(id)!.shares)]));
  };
}
