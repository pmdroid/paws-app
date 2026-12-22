import type { SubIssueDraft } from "../core";
import {
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  ITEM_DEPENDENCY,
  MANAGED_KINDS,
  recordItemFiledIssueSteps,
  saveItemDependenciesSteps,
  setWorkGroupParentSteps,
  workStartSteps,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { saveWorkSteps, type StartActor, type StartRefusal } from "../work-start";

/**
 * Where the follow-ups came from: a plan's steps, a review finding, or the parts a merged pull
 * request left for later.
 */
export type FollowUpKind = "plan" | "finding" | "left_for_later";

export type SaveFollowUpsInput = {
  /** The work item that produced the follow-ups. It must have been started in Paws. */
  originItemId: string;
  kind: FollowUpKind;
  /** The same key saves nothing twice: each draft is saved under `<key>:<n>`. */
  key: string;
  drafts: readonly SubIssueDraft[];
  /** Who proposes the follow-ups. Without one, the person who started the origin does. */
  actor?: StartActor;
  runId?: string | null;
  now: number;
};

export type SavedFollowUp = { id: string; identifier: string; title: string };

export type SaveFollowUpsResult =
  | { ok: true; created: boolean; items: SavedFollowUp[] }
  | { ok: false; refusal: StartRefusal };

const refuse = (message: string) =>
  ({ ok: false, refusal: { reason: "not_found", message } }) as const;

function acceptance(lines: readonly string[]): string | null {
  const kept = lines.map((line) => line.trim()).filter(Boolean);
  return kept.length ? kept.map((line) => `- ${line}`).join("\n") : null;
}

/**
 * Keep follow-up work in Paws: each draft becomes a proposed work item linked to the item that
 * produced it, in that item's repository, waiting for a person to start or dismiss it. Plan
 * steps are children of the plan in its work group, and each draft's `blockedBy` becomes a
 * dependency between the new items. Nothing starts here.
 */
export function* saveFollowUpsSteps(q: Q, input: SaveFollowUpsInput): Steps<SaveFollowUpsResult> {
  const origin = yield* getWorkItemSteps(q, input.originItemId);
  const started = origin && (yield* workStartSteps(q, origin.id));
  if (!origin || !started) return refuse("Paws keeps follow-ups only for work it started itself.");
  const proposer = started.startedBy ?? started.proposedBy;
  const actor = input.actor ?? { workspaceId: started.workspaceId, userId: proposer };
  if (actor.workspaceId !== started.workspaceId)
    return refuse("Paws has no such work in this workspace.");
  const bound = yield* getWorkItemRepositorySteps(q, origin.id);
  const repository = bound ? `${bound.owner}/${bound.repo}` : started.repository;
  const items: WorkItemRecord[] = [];
  let created = false;
  for (const [index, draft] of input.drafts.entries()) {
    const saved = yield* saveWorkSteps(q, {
      actor,
      title: draft.title,
      brief: draft.description,
      acceptanceCriteria: acceptance(draft.acceptanceCriteria),
      repository,
      mode: "code",
      idempotencyKey: `${input.key}:${index + 1}`,
      // A step later in the plan is saved later, so the group lists the steps in plan order.
      now: input.now + index,
    });
    if (!saved.ok) return saved;
    created ||= saved.created;
    items.push(saved.item);
  }
  for (const [index, item] of items.entries()) {
    if (input.kind === "plan") yield* setWorkGroupParentSteps(q, item.id, origin.id);
    const blockers = input.drafts[index]!.blockedBy.flatMap((earlier) =>
      items[earlier] ? [{ kind: ITEM_DEPENDENCY, ref: items[earlier]!.id }] : [],
    );
    if (blockers.length) yield* saveItemDependenciesSteps(q, item.id, blockers);
    const filed = {
      itemId: origin.id,
      sourceRef: item.id,
      identifier: item.key,
      title: item.title,
      url: null,
      started: false,
      runId: input.runId ?? null,
      filedAt: input.now + index,
    };
    const mark = (sourceKind: string, sourceRef: string) =>
      recordItemFiledIssueSteps(q, { ...filed, itemId: item.id, sourceKind, sourceRef });
    yield* recordItemFiledIssueSteps(q, { ...filed, sourceKind: ITEM_DEPENDENCY });
    if (input.kind === "plan") yield* mark(MANAGED_KINDS[0], origin.id);
    if (blockers.length) yield* mark(MANAGED_KINDS[1], blockers.map((b) => b.ref).join(","));
  }
  return {
    ok: true,
    created,
    items: items.map((item) => ({
      id: item.id,
      identifier: item.key,
      title: item.title,
    })),
  };
}
