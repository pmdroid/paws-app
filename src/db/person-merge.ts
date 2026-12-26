import { eq } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { readSettingSteps, claimSettingSteps } from "./settings";

export const hootWriteKey = (id: string) => `integration.hoot.write:${id}`;
const personMergeKey = (id: string) => `person-merge:${id}`;
export const MERGE_ONLY = "person:merge";
type Origin = { id?: string; linearIssueId: string | null; sessionKey: string | null };

export function* markPersonMergeSteps(
  q: Q,
  id: string,
  app: string,
  now: number,
  legacy = MERGE_ONLY,
) {
  yield* claimSettingSteps(q, personMergeKey(id), app, now);
  // Security: Older workers see only this key. A merge restriction alone must not grant status access.
  yield* claimSettingSteps(q, hootWriteKey(id), legacy, now);
}

export function* inheritPersonMergeSteps(
  q: Q,
  parent: Origin,
  ids: readonly string[],
  now: number,
) {
  if (!ids.length) return;
  const app = yield* markingAppSteps(q, parent);
  if (app === null) return;
  const legacy = app === "hoot" && !parent.id ? `split:${parent.linearIssueId}` : MERGE_ONLY;
  for (const id of ids) yield* markPersonMergeSteps(q, id, app, now, legacy);
}

function* markSteps(q: Q, id: string) {
  const app = yield* readSettingSteps(q, personMergeKey(id));
  if (app !== null) return app;
  const legacy = yield* readSettingSteps(q, hootWriteKey(id));
  if (legacy === null) return null;
  return legacy === MERGE_ONLY ? "unknown" : "hoot";
}

export function* personMergeRequiredSteps(q: Q, item: Origin) {
  return (yield* markingAppSteps(q, item)) !== null;
}

function* linearProvenanceSteps(
  q: Q,
  item: { linearIssueId: string | null; sessionKey: string | null },
): Steps<string[]> {
  const { linearSession, parentDelegationIssue, parentDelegation } = q.t;
  const issues = item.linearIssueId === null ? [] : [item.linearIssueId];
  if (item.sessionKey) {
    const session = yield* q.one(
      q.orm
        .select({ issueId: linearSession.issueId })
        .from(linearSession)
        .where(eq(linearSession.sessionId, item.sessionKey)),
    );
    const parent = yield* q.one(
      q.orm
        .select({ issueId: parentDelegation.parentIssueId })
        .from(parentDelegationIssue)
        .innerJoin(
          parentDelegation,
          eq(parentDelegation.delegationId, parentDelegationIssue.parentDelegationId),
        )
        .where(eq(parentDelegationIssue.sessionId, item.sessionKey)),
    );
    if (session?.issueId) issues.push(session.issueId);
    if (parent?.issueId) issues.push(parent.issueId);
  }
  return issues;
}

const MAX_ANCESTRY = 32;

// Invariant: Missing work, cycles and ancestry beyond the limit must never authorize a merge.
function* markingAppSteps(q: Q, item: Origin): Steps<string | null> {
  const { issueSplit, issueSplitPart, workItem } = q.t;
  const issues = item.id === undefined ? yield* linearProvenanceSteps(q, item) : [];
  let next = item.id ?? null;
  const ancestors = new Set<string>();
  while (next !== null) {
    if (ancestors.size >= MAX_ANCESTRY || ancestors.has(next)) return "unknown";
    ancestors.add(next);
    const app = yield* markSteps(q, next);
    if (app !== null) return app;
    const row = yield* q.one(
      q.orm
        .select({
          linearIssueId: workItem.linearIssueId,
          sessionKey: workItem.sessionKey,
          sourceIssueId: workItem.issueExternalId,
          parentItemId: workItem.parentItemId,
        })
        .from(workItem)
        .where(eq(workItem.id, next)),
    );
    if (!row) return "unknown";
    if (row.sourceIssueId !== null) issues.push(row.sourceIssueId);
    issues.push(...(yield* linearProvenanceSteps(q, row)));
    next = row.parentItemId;
  }
  const checked = new Set<string>();
  for (const issue of issues) {
    const path = new Set<string>();
    let id: string | null = issue;
    while (id !== null && !checked.has(id)) {
      if (path.has(id) || checked.size + path.size >= MAX_ANCESTRY) return "unknown";
      path.add(id);
      const app = yield* markSteps(q, id);
      if (app !== null) return app;
      const split: { issueId: string } | undefined = yield* q.one(
        q.orm
          .select({ issueId: issueSplit.parentIssueId })
          .from(issueSplitPart)
          .innerJoin(issueSplit, eq(issueSplit.id, issueSplitPart.splitId))
          .where(eq(issueSplitPart.issueId, id)),
      );
      id = split?.issueId ?? null;
    }
    for (const visited of path) checked.add(visited);
  }
  return null;
}
