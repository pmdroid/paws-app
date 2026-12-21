import { and, asc, eq, inArray, isNull, notInArray, or } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { itemKeySql } from "./item-key";
import { ACTIONABLE_LINK_REASONS, ACTIONABLE_WAIT_KINDS } from "./waits";
import { workspaceMemberSteps, workspaceMemberUsable } from "./workspace";

/** One open wait on work the person started, as their Needs your input list shows it. */
export type NeedsInputEntry = {
  questionId: string;
  itemId: string;
  /** The item's readable key: its issue's key, or its id for work with no issue. */
  itemKey: string;
  title: string;
  kind: string;
  reason: string | null;
  askedAt: number;
};

const ENDED = ["cancelled", "merged", "failed", "completed"];
const LIMIT = 200;

/**
 * The waits that need this person: open waits from the actionable-wait policy on items they
 * started (the item's owner), that they can still see. A wait shows once however often its
 * event was retried, and leaves the list when it is answered, cancelled or superseded, when its
 * run is replaced, or when the person is no longer an active member of the workspace.
 */
export function* needsInputSteps(
  q: Q,
  input: { workspaceId: string; userId: string; sessionIds: readonly string[] },
): Steps<NeedsInputEntry[]> {
  if (!workspaceMemberUsable(yield* workspaceMemberSteps(q, input.workspaceId, input.userId)))
    return [];
  const { question, workItem } = q.t;
  // Work with no source has no Linear session to check: every member can see it.
  const pawsOnly = and(isNull(workItem.linearIssueId), isNull(workItem.sessionKey));
  const visible =
    input.sessionIds.length === 0
      ? pawsOnly
      : or(pawsOnly, inArray(workItem.sessionKey, [...input.sessionIds]));
  const rows = yield* q.all(
    q.orm
      .select({
        questionId: question.id,
        itemId: workItem.id,
        itemKey: itemKeySql(workItem),
        title: workItem.title,
        kind: question.kind,
        reason: question.reason,
        askedAt: question.createdAt,
      })
      .from(question)
      .innerJoin(workItem, eq(workItem.id, question.itemId))
      .where(
        and(
          eq(question.status, "open"),
          isNull(question.cancelledAt),
          or(
            inArray(question.kind, [...ACTIONABLE_WAIT_KINDS]),
            and(eq(question.kind, "link"), inArray(question.reason, [...ACTIONABLE_LINK_REASONS])),
          ),
          or(isNull(question.runId), eq(question.runId, workItem.currentRunId)),
          eq(workItem.ownerUserId, input.userId),
          eq(workItem.cancelRequested, 0),
          notInArray(workItem.state, ENDED),
          visible,
        ),
      )
      .orderBy(asc(question.createdAt), asc(question.id))
      .limit(LIMIT),
  );
  return rows;
}
