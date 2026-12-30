import { eq } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { filedIssueOriginsSteps, trackerIssueOriginsSteps } from "./item-filed-issues";
import { readSettingSteps, claimSettingSteps } from "./settings";
import { ITEM_DEPENDENCY } from "./task-blocks";
import { workScheduleSteps } from "./work-schedules";

export const hootWriteKey = (id: string) => `integration.hoot.write:${id}`;
export const personMergeKey = (id: string) => `person-merge:${id}`;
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
  const app = yield* markingAppSteps(q, parent);
  if (app === null) return;
  const legacy =
    app === "hoot" && parent.linearIssueId ? `split:${parent.linearIssueId}` : MERGE_ONLY;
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

function* sessionIssuesSteps(q: Q, sessionKey: string | null): Steps<string[]> {
  const { linearSession, parentDelegationIssue, parentDelegation } = q.t;
  if (!sessionKey) return [];
  const session = yield* q.one(
    q.orm
      .select({ issueId: linearSession.issueId })
      .from(linearSession)
      .where(eq(linearSession.sessionId, sessionKey)),
  );
  const parent = yield* q.one(
    q.orm
      .select({ issueId: parentDelegation.parentIssueId })
      .from(parentDelegationIssue)
      .innerJoin(
        parentDelegation,
        eq(parentDelegation.delegationId, parentDelegationIssue.parentDelegationId),
      )
      .where(eq(parentDelegationIssue.sessionId, sessionKey)),
  );
  return [session?.issueId, parent?.issueId].filter((id) => !!id) as string[];
}

const MAX_ANCESTRY = 32;
const SCHEDULED = /^schedule:([^:]+):\d{4}-\d{2}-\d{2}$/;

type TracedWork = {
  sessionKey: string | null;
  parentItemId: string | null;
  issues: string[];
  sources: string[];
};

/* Why: The work Paws made this item from: what filed it, what filed or split off its tracker issue, and the saved proposal its schedule repeats. */
function* tracedWorkSteps(q: Q, itemId: string): Steps<TracedWork | null> {
  const { workItem, workStart, issueSplit, issueSplitPart } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        sessionKey: workItem.sessionKey,
        parentItemId: workItem.parentItemId,
        issue: workItem.issueExternalId,
        sessionIssue: workItem.linearIssueId,
        startKey: workStart.idempotencyKey,
      })
      .from(workItem)
      .leftJoin(workStart, eq(workStart.itemId, workItem.id))
      .where(eq(workItem.id, itemId)),
  );
  if (!row) return null;
  const { issue, sessionIssue, startKey, ...work } = row;
  const issues = [...new Set([issue, sessionIssue])].filter((id) => id !== null);
  const sources = new Set<string>();
  for (const link of yield* filedIssueOriginsSteps(q, ITEM_DEPENDENCY, itemId))
    sources.add(link.itemId);
  for (const id of issues) {
    for (const link of yield* trackerIssueOriginsSteps(q, id)) sources.add(link.itemId);
    const split = yield* q.one(
      q.orm
        .select({ itemId: issueSplit.itemId })
        .from(issueSplitPart)
        .innerJoin(issueSplit, eq(issueSplit.id, issueSplitPart.splitId))
        .where(eq(issueSplitPart.issueId, id)),
    );
    if (split) sources.add(split.itemId);
  }
  const scheduleId = startKey?.match(SCHEDULED)?.[1];
  // Security: A schedule that is gone leaves its own id, which no work item has, so the trace ends as unknown.
  if (scheduleId)
    sources.add((yield* workScheduleSteps(q, scheduleId))?.sourceItemId ?? scheduleId);
  return { ...work, issues, sources: [...sources] };
}

/* Invariant: A path that is still going after the limit is a loop or too long. Several short paths to the same work are neither. */
function pathTooLong(edges: ReadonlyMap<string, readonly string[]>): boolean {
  let level: ReadonlySet<string> = new Set(edges.keys());
  for (let step = 0; step <= MAX_ANCESTRY; step++) {
    level = new Set([...level].flatMap((id) => edges.get(id) ?? []));
    if (level.size === 0) return false;
  }
  return true;
}

/* Security: Reads the first mark on this item or on the work it comes from, nearest first. Missing work, a loop and more than `MAX_ANCESTRY` steps are "unknown", never unmarked. `parents` also follows groups, which a person can change by hand, so only a rule that already covers grouped work asks for it. */
export function* traceWorkSteps<T>(
  q: Q,
  itemId: string,
  input: {
    mark: (id: string) => Steps<T | null>;
    parents?: boolean;
    visit?: (work: TracedWork) => void;
  },
): Steps<T | "unknown" | null> {
  const sources = new Map<string, readonly string[]>();
  const parents = new Map<string, readonly string[]>();
  let missing = false;
  let level = [itemId];
  for (let step = 0; level.length > 0; step++) {
    if (step > MAX_ANCESTRY) return "unknown";
    const next = new Set<string>();
    for (const id of level) {
      const mark = yield* input.mark(id);
      if (mark !== null) return mark;
      const work = yield* tracedWorkSteps(q, id);
      if (work === null) {
        missing = true;
        continue;
      }
      input.visit?.(work);
      const parent = input.parents && work.parentItemId !== null ? [work.parentItemId] : [];
      sources.set(id, work.sources);
      parents.set(id, parent);
      for (const from of [...work.sources, ...parent]) next.add(from);
    }
    level = [...next].filter((id) => !sources.has(id));
  }
  return missing || pathTooLong(sources) || pathTooLong(parents) ? "unknown" : null;
}

// Invariant: Missing work, cycles and ancestry beyond the limit must never authorize a merge.
function* markingAppSteps(q: Q, item: Origin): Steps<string | null> {
  const { issueSplit, issueSplitPart } = q.t;
  const issues = new Set(yield* sessionIssuesSteps(q, item.sessionKey));
  if (item.linearIssueId !== null) issues.add(item.linearIssueId);
  if (item.id !== undefined) {
    const sessions = new Set<string>();
    const app = yield* traceWorkSteps(q, item.id, {
      mark: (id) => markSteps(q, id),
      parents: true,
      visit(work) {
        for (const id of work.issues) issues.add(id);
        if (work.sessionKey) sessions.add(work.sessionKey);
      },
    });
    if (app !== null) return app;
    for (const session of sessions)
      for (const id of yield* sessionIssuesSteps(q, session)) issues.add(id);
  }
  const checked = new Set<string>();
  for (const issue of issues) {
    const path = new Set<string>();
    let id: string | null = issue;
    while (id !== null && !checked.has(id)) {
      if (path.has(id) || path.size >= MAX_ANCESTRY) return "unknown";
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
