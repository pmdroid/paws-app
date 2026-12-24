import { and, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { workItemLabels, workItemProject, type WorkBrief, type WorkItemProject } from "../core";
import { type Q, type Steps, type Db } from "./db";

/** The project and labels a work item keeps as plain fields, whatever its source. */
export type WorkItemScope = { project: WorkItemProject | null; labels: string[] };

function projectSet(q: Q, value: WorkItemProject | null) {
  const { workItem } = q.t;
  const project = workItemProject(value);
  const id = project?.id ?? null;
  const sameProject =
    id === null ? sql`${workItem.projectId} IS NULL` : sql`${workItem.projectId} = ${id}`;
  // A missing name keeps the stored one only while the project id stays the same.
  const projectName: string | SQL =
    project?.name ?? sql`CASE WHEN ${sameProject} THEN ${workItem.projectName} ELSE NULL END`;
  return { projectId: id, projectName };
}

export function* getWorkItemProjectIdSteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm.select({ id: workItem.projectId }).from(workItem).where(eq(workItem.id, itemId)),
  );
  return row?.id ?? null;
}

/** The issue text and labels a source plugin stored for the item, or null for any other item. */
export function* sourceIssueHintsSteps(
  q: Q,
  itemId: string,
): Steps<{ text: string; labels: string[] } | null> {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ brief: workItem.brief, labels: workItem.labels })
      .from(workItem)
      .where(and(eq(workItem.id, itemId), isNotNull(workItem.issueInstance))),
  );
  if (!row) return null;
  return {
    text: (row.brief as WorkBrief | null)?.issue.description ?? "",
    labels: workItemLabels(row.labels),
  };
}

/** The item's project and labels, or null when there is no such item. */
export function* getWorkItemScopeSteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: workItem.projectId, name: workItem.projectName, labels: workItem.labels })
      .from(workItem)
      .where(eq(workItem.id, itemId)),
  );
  if (!row) return null;
  const scope: WorkItemScope = {
    project: row.id === null ? null : { id: row.id, name: row.name },
    labels: workItemLabels(Array.isArray(row.labels) ? row.labels : []),
  };
  return scope;
}

export function* saveWorkItemProjectSteps(q: Q, itemId: string, project: WorkItemProject | null) {
  const { workItem } = q.t;
  yield* q.exec(q.orm.update(workItem).set(projectSet(q, project)).where(eq(workItem.id, itemId)));
}

/** Records the item's project, from the source's snapshot or from the person starting the work. */
export async function saveWorkItemProject(
  store: Db,
  itemId: string,
  project: WorkItemProject | null,
): Promise<void> {
  await store.run((q) => saveWorkItemProjectSteps(q, itemId, project));
}

/** Replaces the item's labels. */
export function* saveWorkItemLabelsSteps(q: Q, itemId: string, labels: readonly string[]) {
  const { workItem } = q.t;
  yield* q.exec(
    q.orm
      .update(workItem)
      .set({ labels: workItemLabels(labels) })
      .where(eq(workItem.id, itemId)),
  );
}

export function* applyLinearIssueProjectSteps(
  q: Q,
  linearIssueId: string,
  project: WorkItemProject | null,
) {
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(workItem)
      .set(projectSet(q, project))
      .where(eq(workItem.linearIssueId, linearIssueId))
      .returning({ id: workItem.id }),
  );
  return rows.length;
}

/** Moves every item for a Linear issue to the project an issue webhook reported. */
export async function applyLinearIssueProject(
  store: Db,
  linearIssueId: string,
  project: WorkItemProject | null,
): Promise<number> {
  return store.run((q) => applyLinearIssueProjectSteps(q, linearIssueId, project));
}

/** Gives every item for a Linear issue the labels an issue webhook reported. */
export function* applyLinearIssueLabelsSteps(
  q: Q,
  linearIssueId: string,
  labels: readonly string[],
) {
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(workItem)
      .set({ labels: workItemLabels(labels) })
      .where(eq(workItem.linearIssueId, linearIssueId))
      .returning({ id: workItem.id }),
  );
  return rows.length;
}
