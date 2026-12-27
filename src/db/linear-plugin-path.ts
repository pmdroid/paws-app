import { and, eq, isNotNull, isNull, notInArray } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q, Steps } from "./db";

export function* linearWorkspaceForOrganizationSteps(
  q: Q,
  organizationId: string,
): Steps<string | null> {
  const { workspace } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: workspace.id })
      .from(workspace)
      .where(eq(workspace.linearOrganizationId, organizationId))
      .orderBy(workspace.id),
  );
  return rows.length === 1 ? rows[0]!.id : null;
}

/* Invariant: Open work that the old Linear path started. The Linear plugin finds work by its install, and these items have none, so nothing would reach them after the old path is gone. */
export function* openOldPathLinearItemsSteps(q: Q, limit: number): Steps<string[]> {
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ key: workItem.linearIdentifier, title: workItem.title })
      .from(workItem)
      .where(
        and(
          isNotNull(workItem.linearIssueId),
          isNull(workItem.issueInstance),
          isNull(workItem.archivedAt),
          notInArray(workItem.state, [...TERMINAL_WORK_ITEM_STATES]),
        ),
      )
      .orderBy(workItem.createdAt)
      .limit(limit),
  );
  return rows.map((row) => row.key ?? row.title);
}
