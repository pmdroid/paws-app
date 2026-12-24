import { and, asc, eq, notExists, notInArray, sql } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES, type WorkBrief } from "../core";
import type { Q, Steps } from "./db";
import type { ProposedWorkScope } from "./work-start";

export type SourceIssueWork = {
  itemId: string;
  workspaceId: string;
  state: string;
  brief: WorkBrief | null;
};

/** The open work a source install started from one of its issues, locked against other writers. */
export function* openSourceIssueWorkSteps(
  q: Q,
  issue: { instance: string; externalId: string },
): Steps<SourceIssueWork[]> {
  const { workItem, workStart } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: workItem.id,
        workspaceId: workStart.workspaceId,
        state: workItem.state,
        brief: workItem.brief,
      })
      .from(workItem)
      .innerJoin(workStart, eq(workStart.itemId, workItem.id))
      .where(
        and(
          eq(workItem.issueInstance, issue.instance),
          eq(workItem.issueExternalId, issue.externalId),
          notInArray(workItem.state, [...TERMINAL_WORK_ITEM_STATES]),
        ),
      )
      .orderBy(asc(workItem.id))
      .for("update", { of: workItem }),
  );
  return rows.map((row) => ({ ...row, brief: row.brief as WorkBrief | null }));
}

export function* saveSourceIssueScopeSteps(
  q: Q,
  itemId: string,
  scope: ProposedWorkScope,
): Steps<void> {
  const { workItem } = q.t;
  yield* q.exec(
    q.orm
      .update(workItem)
      .set({
        teamId: scope.team?.id ?? null,
        teamName: scope.team?.name ?? null,
        projectId: scope.project?.id ?? null,
        projectName: scope.project?.name ?? null,
        labels: scope.labels,
      })
      .where(eq(workItem.id, itemId)),
  );
}

/** Takes the source's new text while no agent has run on the item. */
export function* saveUnstartedWorkTextSteps(
  q: Q,
  itemId: string,
  text: { title: string; brief: WorkBrief },
): Steps<void> {
  const { run, workItem } = q.t;
  yield* q.exec(
    q.orm
      .update(workItem)
      .set(text)
      .where(
        and(
          eq(workItem.id, itemId),
          notExists(
            q.orm
              .select({ one: sql`1` })
              .from(run)
              .where(eq(run.itemId, itemId)),
          ),
        ),
      ),
  );
}
