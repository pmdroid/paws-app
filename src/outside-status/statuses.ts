import type { OutsideStatuses } from "../db";
import { FLOW_RULES } from "../issue-flows";
import { itemIssueVmPhasesSteps } from "../issue-vm";
import {
  itemLeavingStatusesSteps,
  outsideOf,
  type LeavingReads,
  type OutsideStatus,
} from "../item-phase";

/* Security: What a place outside of Paws is told of work, with the words that an admin lets it have. */
export function createOutsideStatuses(
  says: Pick<LeavingReads, "words" | "codeHost">,
): OutsideStatuses<OutsideStatus> {
  const reads = { ...says, flows: FLOW_RULES, vms: itemIssueVmPhasesSteps };
  return function* (q, asks, now) {
    const found = yield* itemLeavingStatusesSteps(q, [...asks.keys()], now, reads);
    return new Map([...found].map(([id, status]) => [id, outsideOf(status, asks.get(id)!.shares)]));
  };
}
