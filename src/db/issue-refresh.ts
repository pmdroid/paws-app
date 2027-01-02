import { isAtSql, workAt } from "./work-at";
import { not, and, asc, desc, eq, notExists, or, sql } from "drizzle-orm";
import { isOver, OVER, type WorkAt, type WorkBrief, type WorkItemState } from "../core";
import { freezeAcceptance } from "./acceptance";
import type { Q, Steps } from "./db";
import type { ProposedWorkScope } from "./work-start";

export type SourceIssueWork = {
  itemId: string;
  workspaceId: string;
  state: WorkItemState;
  at: WorkAt | null;
  brief: WorkBrief | null;
};

export function* sourceIssueHistorySteps(q: Q, instance: string, externalId: string) {
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ state: workItem.state, at: workAt(q), createdAt: workItem.createdAt })
      .from(workItem)
      .where(and(eq(workItem.issueInstance, instance), eq(workItem.issueExternalId, externalId)))
      .orderBy(desc(workItem.createdAt)),
  );
  return {
    open: rows.some((row) => !isOver(row)),
    latest: rows[0] ?? null,
  };
}

export function* sourceWorkOpenSteps(q: Q, instance: string): Steps<boolean> {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(and(eq(workItem.issueInstance, instance), not(isAtSql(q, workItem, ...OVER))))
      .limit(1),
  );
  return row !== undefined;
}

/* Why: The key of the open work on this issue, which a person names by its key or its id. */
export function* openIssueKeySteps(
  q: Q,
  wanted: { workspaceId: string; instance: string; issue: string },
): Steps<string | null> {
  const { workItem, workStart } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ key: workItem.issueKey })
      .from(workItem)
      .innerJoin(workStart, eq(workStart.itemId, workItem.id))
      .where(
        and(
          eq(workStart.workspaceId, wanted.workspaceId),
          eq(workItem.issueInstance, wanted.instance),
          or(eq(workItem.issueKey, wanted.issue), eq(workItem.issueExternalId, wanted.issue)),
          not(isAtSql(q, workItem, ...OVER)),
        ),
      )
      .orderBy(desc(workItem.createdAt))
      .limit(1),
  );
  return row?.key ?? null;
}

/* Why: The newest work on this issue in one workspace, open or not. */
export function* sourceIssueItemSteps(
  q: Q,
  wanted: { workspaceId: string; instance: string; issue: string },
): Steps<{ id: string; createdAt: number } | null> {
  const { workItem, workStart } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: workItem.id, createdAt: workItem.createdAt })
      .from(workItem)
      .innerJoin(workStart, eq(workStart.itemId, workItem.id))
      .where(
        and(
          eq(workStart.workspaceId, wanted.workspaceId),
          eq(workItem.issueInstance, wanted.instance),
          eq(workItem.issueExternalId, wanted.issue),
        ),
      )
      .orderBy(desc(workItem.createdAt), desc(workItem.id))
      .limit(1),
  );
  return row ?? null;
}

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
        ...{ state: workItem.state, at: workAt(q) },
        brief: workItem.brief,
      })
      .from(workItem)
      .innerJoin(workStart, eq(workStart.itemId, workItem.id))
      .where(
        and(
          eq(workItem.issueInstance, issue.instance),
          eq(workItem.issueExternalId, issue.externalId),
          not(isAtSql(q, workItem, ...OVER)),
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

export function* saveUnstartedWorkTextSteps(
  q: Q,
  itemId: string,
  text: { title: string; brief: WorkBrief },
): Steps<void> {
  const { run, workItem } = q.t;
  yield* q.exec(
    q.orm
      .update(workItem)
      .set({ ...text, acceptanceSnapshot: freezeAcceptance(text.brief) })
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
