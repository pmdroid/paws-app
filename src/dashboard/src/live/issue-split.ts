import { parseSubIssue } from "../../../core";
import {
  itemIssueSplitsSteps,
  openQuestionKindsSteps,
  splitPartsSteps,
  type Db,
  type IssueSplit,
  type WorkItemFact,
  type WorkItemRecord,
} from "../../../db";
import { dashboardIssuePath } from "../../../dashboard-links";
import type { StatusSplit, StatusSplitDraft } from "../contract";
import { itemState, latestByLinearIssue, publicId } from "./provider";

/**
 * The latest split stored for `record`, as the issue page shows it. Reads only: the decision
 * stays with the split question and its answer path.
 */
export async function splitFor(
  store: Db,
  record: WorkItemRecord,
  visible: readonly WorkItemRecord[],
  facts: ReadonlyMap<string, WorkItemFact>,
): Promise<StatusSplit | undefined> {
  const read = await store.run(function* (q) {
    const splits = yield* itemIssueSplitsSteps(q, record.id);
    const split = splits.at(-1);
    if (split === undefined) return null;
    const open =
      split.questionId === null
        ? new Map<string, string>()
        : yield* openQuestionKindsSteps(q, [split.questionId]);
    return {
      split,
      revision: splits.length,
      open: split.questionId !== null && open.has(split.questionId),
      parts: yield* splitPartsSteps(q, split.id),
    };
  });
  if (read === null) return undefined;
  const { split, revision, open, parts } = read;
  const items = latestByLinearIssue(visible, facts);
  return {
    id: split.id,
    status: split.status,
    questionId: split.questionId,
    stale:
      split.status === "asked" &&
      (!open || record.state !== "awaiting_input" || record.cancelRequested),
    revision,
    proposedAt: iso(split.createdAt),
    filedAt: split.filedAt === null ? null : iso(split.filedAt),
    closedAt: split.closedAt === null ? null : iso(split.closedAt),
    drafts: split.drafts.map(draftOf),
    children: parts.map((part) => {
      const child = items.get(part.id);
      return {
        position: part.position,
        identifier: part.identifier,
        url: part.url,
        merged: part.mergedAt !== null,
        ...(child === undefined
          ? {}
          : { path: dashboardIssuePath(publicId(child)), state: itemState(child.state) }),
      };
    }),
  };
}

function draftOf(draft: IssueSplit["drafts"][number]): StatusSplitDraft {
  const { change, ...sections } = parseSubIssue(draft.description);
  return {
    title: draft.title,
    ...sections,
    ...(change === undefined ? {} : { change: [...change] }),
    acceptance: [...draft.acceptanceCriteria],
    waitsFor: [...draft.blockedBy],
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
