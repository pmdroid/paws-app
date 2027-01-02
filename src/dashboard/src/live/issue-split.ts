import { parseSubIssue } from "../../../core";
import {
  itemIssueSplitsSteps,
  openQuestionKindsSteps,
  splitOfPartSteps,
  splitPartIdForWorkSteps,
  splitPartsSteps,
  type Db,
  type IssueSplit,
  type WorkItemFact,
  type WorkItemRecord,
} from "../../../db";
import { dashboardIssuePath } from "../../../dashboard-links";
import { waitingFlowSteps } from "../../../issue-flows";
import type {
  StatusItemFlow,
  StatusQuestion,
  StatusSplit,
  StatusSplitDraft,
  StatusSplitParent,
} from "../contract";
import { itemState, latestByIssue, publicId } from "./provider";
import type { StatusesOf } from "./statuses";

/* Invariant: The open questions of the given items, by public item id, as the viewer's own question list shows them: an item or question the viewer cannot see is never in it. */
export type ChildQuestions = (
  itemIds: readonly string[],
) => Promise<ReadonlyMap<string, StatusQuestion[]>>;

export async function splitFor(
  store: Db,
  record: WorkItemRecord,
  visible: readonly WorkItemRecord[],
  facts: ReadonlyMap<string, WorkItemFact>,
  statusesOf: StatusesOf,
  childQuestions?: ChildQuestions,
): Promise<StatusSplit | undefined> {
  const read = await store.run(function* (q) {
    const splits = yield* itemIssueSplitsSteps(q, record.id);
    const split = splits.at(-1);
    if (split === undefined) return null;
    const open =
      split.questionId === null
        ? new Map<string, string>()
        : yield* openQuestionKindsSteps(q, [split.questionId]);
    const parts = yield* splitPartsSteps(q, split.id);
    const items = latestByIssue(visible, facts);
    for (const item of visible) {
      if (!item.issue || !parts.some((part) => part.id === item.issue?.externalId)) continue;
      const id = yield* splitPartIdForWorkSteps(q, item);
      if (id && !items.has(id)) items.set(id, item);
    }
    const flows = new Map<string, { flow?: StatusItemFlow }>();
    for (const { id } of parts) {
      const child = items.get(id);
      if (child?.state === "proposed") flows.set(id, yield* waitingFlowSteps(q, child.id));
    }
    return {
      split,
      revision: splits.length,
      open: split.questionId !== null && open.has(split.questionId),
      ...{ parts, items, flows },
    };
  });
  if (read === null) return undefined;
  const { split, revision, open, parts, items, flows } = read;
  const children = parts.flatMap((part) => {
    const child = items.get(part.id);
    return child === undefined ? [] : [publicId(child)];
  });
  const questions =
    childQuestions === undefined || children.length === 0
      ? new Map<string, StatusQuestion[]>()
      : await childQuestions(children);
  const statuses = await statusesOf(parts.flatMap(({ id }) => items.get(id) ?? []));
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
        ...(part.mergedAt === null ? {} : { mergedAt: iso(part.mergedAt) }),
        ...(child === undefined
          ? {}
          : {
              path: dashboardIssuePath(publicId(child)),
              state: itemState(child.state),
              status: statuses.get(child.id)!,
              ...flows.get(part.id),
              questions: questions.get(publicId(child)) ?? [],
            }),
      };
    }),
  };
}

/* Why: The split that filed `record`'s issue as a sub-issue, as the sub-issue's own page shows it. The parent's split comes only when the viewer can open the parent; otherwise its identifier. */
export async function splitParentFor(
  store: Db,
  record: WorkItemRecord,
  visible: readonly WorkItemRecord[],
  facts: ReadonlyMap<string, WorkItemFact>,
  statusesOf: StatusesOf,
): Promise<StatusSplitParent | undefined> {
  const found = await store.run(function* (q) {
    const partId = yield* splitPartIdForWorkSteps(q, record);
    return partId === null ? null : yield* splitOfPartSteps(q, partId);
  });
  if (found === null) return undefined;
  const { split, position } = found;
  const parent = visible.find((entry) => entry.id === split.itemId);
  if (parent === undefined) return { identifier: split.parentIdentifier, position };
  const parentSplit = await splitFor(store, parent, visible, facts, statusesOf);
  return {
    identifier: publicId(parent),
    path: dashboardIssuePath(publicId(parent)),
    position,
    ...(parentSplit?.id === split.id ? { split: parentSplit } : {}),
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
