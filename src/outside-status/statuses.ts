import { dashboardPath } from "../dashboard-links";
import type { OutsideStatuses } from "../db";
import { FLOW_RULES } from "../issue-flows";
import { itemIssueVmPhasesSteps } from "../issue-vm";
import { itemStatusesSteps, outsideOf, type OutsideStatus, type StatusReads } from "../item-phase";

/* Security: A place outside of Paws is no person, so it has no button, no name of a runner and no text of an issue. The words of the
 * runs are read here, and `outsideOf` writes each field that leaves. */
export function createOutsideStatuses(
  says: Pick<StatusReads, "words" | "codeHost">,
): OutsideStatuses<OutsideStatus> {
  const reads: StatusReads = {
    ...says,
    ...{ flows: FLOW_RULES, path: dashboardPath, vms: itemIssueVmPhasesSteps },
    ...{ runnerNames: new Set(), issues: new Set(), accessDetail: false, runs: "all" },
    viewer: { userId: null, admin: false },
  };
  return function* (q, asks, now) {
    const found = yield* itemStatusesSteps(q, [...asks.keys()], now, reads);
    return new Map([...found].map(([id, status]) => [id, outsideOf(status, asks.get(id)!.shares)]));
  };
}
