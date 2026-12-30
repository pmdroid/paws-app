import { itemWorkspaceIdsSteps, type Db, type WorkItemRecord } from "../../../db";
import { itemIssueVmStatusSteps } from "../../../issue-vm";
import { currentPhasesForItemsSteps } from "../../../item-phase";
import type { StatusCurrentPhase } from "../contract";

export async function currentPhasesFor(
  store: Db,
  records: readonly WorkItemRecord[],
  sessionIds: readonly string[] | undefined,
  now: number,
): Promise<Map<string, StatusCurrentPhase>> {
  if (records.length === 0) return new Map();
  const issues =
    sessionIds === undefined ? ("all" as const) : new Set(records.map((record) => record.key));
  return store.run(function* (q) {
    const workspaces = yield* itemWorkspaceIdsSteps(
      q,
      records.map((record) => record.id),
    );
    const groups = new Map<string, string[]>();
    for (const [id, workspaceId] of workspaces)
      if (workspaceId !== null) groups.set(workspaceId, [...(groups.get(workspaceId) ?? []), id]);
    const phases = new Map<string, StatusCurrentPhase>();
    for (const [workspaceId, ids] of groups) {
      const found = yield* currentPhasesForItemsSteps(
        q,
        ids,
        now,
        {
          kind: "dashboard",
          workspaceId,
          runnerNames: "all",
          issues,
          accessDetail: sessionIds === undefined,
        },
        function* (read, itemId, at) {
          return (yield* itemIssueVmStatusSteps(read, itemId, at)).phase;
        },
      );
      for (const [id, phase] of found) phases.set(id, phase.currentPhase);
    }
    return phases;
  });
}
