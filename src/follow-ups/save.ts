import type { SubIssueDraft } from "../core";
import {
  enqueueFollowUpIssuesSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  ITEM_DEPENDENCY,
  MANAGED_KINDS,
  ownerWorkspaceSteps,
  recordItemFiledIssueSteps,
  saveItemDependenciesSteps,
  setWorkGroupParentSteps,
  workStartSteps,
  type Q,
  type Steps,
  type WorkItemRecord,
  type WorkStartRecord,
} from "../db";
import { saveWorkSteps, startWorkSteps, type StartActor, type StartRefusal } from "../work-start";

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

type DraftItemsInput = {
  key: string;
  drafts: readonly SubIssueDraft[];
  actor: StartActor;
  repository: string | null;
  now: number;
};

function* saveDraftItemsSteps(q: Q, input: DraftItemsInput) {
  const items: WorkItemRecord[] = [];
  const starts: WorkStartRecord[] = [];
  let created = false;
  for (const [index, draft] of input.drafts.entries()) {
    const saved = yield* saveWorkSteps(q, {
      actor: input.actor,
      title: draft.title,
      brief: draft.description,
      acceptanceCriteria: acceptance(draft.acceptanceCriteria),
      repository: input.repository,
      mode: "code",
      idempotencyKey: `${input.key}:${index + 1}`,
      // A step later in the plan is saved later, so the group lists the steps in plan order.
      now: input.now + index,
    });
    if (!saved.ok) return saved;
    created ||= saved.created;
    items.push(saved.item);
    starts.push(saved.start);
  }
  return { ok: true as const, created, items, starts };
}

type DraftGroupingInput = {
  drafts: readonly SubIssueDraft[];
  group: boolean;
  started: boolean;
  runId: string | null;
  now: number;
};

function* groupDraftItemsSteps(
  q: Q,
  originItemId: string,
  items: readonly WorkItemRecord[],
  input: DraftGroupingInput,
) {
  for (const [index, item] of items.entries()) {
    if (input.group) yield* setWorkGroupParentSteps(q, item.id, originItemId);
    const blockers = input.drafts[index]!.blockedBy.flatMap((earlier) =>
      items[earlier] ? [{ kind: ITEM_DEPENDENCY, ref: items[earlier]!.id }] : [],
    );
    if (blockers.length) yield* saveItemDependenciesSteps(q, item.id, blockers);
    const filed = {
      itemId: originItemId,
      sourceRef: item.id,
      identifier: item.key,
      title: item.title,
      url: null,
      started: input.started,
      runId: input.runId,
      filedAt: input.now + index,
    };
    yield* recordItemFiledIssueSteps(q, { ...filed, sourceKind: ITEM_DEPENDENCY });
    const mark = (sourceKind: string, sourceRef: string) =>
      recordItemFiledIssueSteps(q, {
        ...filed,
        itemId: item.id,
        started: false,
        sourceKind,
        sourceRef,
      });
    if (input.group) yield* mark(MANAGED_KINDS[0], originItemId);
    if (blockers.length) yield* mark(MANAGED_KINDS[1], blockers.map((b) => b.ref).join(","));
  }
}

const savedFollowUps = (items: readonly WorkItemRecord[]): SavedFollowUp[] =>
  items.map((item) => ({ id: item.id, identifier: item.key, title: item.title }));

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
  const saved = yield* saveDraftItemsSteps(q, {
    key: input.key,
    drafts: input.drafts,
    actor,
    repository,
    now: input.now,
  });
  if (!saved.ok) return saved;
  yield* groupDraftItemsSteps(q, origin.id, saved.items, {
    drafts: input.drafts,
    group: input.kind === "plan",
    started: false,
    runId: input.runId ?? null,
    now: input.now,
  });
  if (saved.created)
    yield* enqueueFollowUpIssuesSteps(
      q,
      origin.id,
      {
        key: input.key,
        from: input.kind,
        repository,
        drafts: input.drafts,
        itemIds: saved.items.map((item) => item.id),
      },
      input.now,
    );
  return { ok: true, created: saved.created, items: savedFollowUps(saved.items) };
}

export type SaveSplitChildrenInput = {
  /** The native parent work item the split belongs to. */
  originItemId: string;
  /** The stored split approval; each child's start key is `<splitId>:<position>`. */
  splitId: string;
  drafts: readonly SubIssueDraft[];
  actor: StartActor;
  repository: string | null;
  runId?: string | null;
  now: number;
};

export type SaveSplitChildrenResult =
  | { ok: true; created: boolean; items: SavedFollowUp[] }
  | { ok: false; refusal: StartRefusal };

/**
 * Apply an approved native split: save each draft as child work in Paws in the parent's group,
 * link dependencies from `blockedBy`, then start each child through the core start command.
 * Saving and starting are keyed by the split and position, so a repeated call creates and starts
 * nothing twice and finishes anything an earlier partial attempt left undone.
 */
export function* saveAndStartSplitChildrenSteps(
  q: Q,
  input: SaveSplitChildrenInput,
): Steps<SaveSplitChildrenResult> {
  const origin = yield* getWorkItemSteps(q, input.originItemId);
  if (!origin) return refuse("Paws has no such work in this workspace.");
  const owner = yield* ownerWorkspaceSteps(q, input.originItemId);
  if (owner !== null && owner !== input.actor.workspaceId)
    return refuse("Paws has no such work in this workspace.");
  const saved = yield* saveDraftItemsSteps(q, {
    key: `split:${input.splitId}`,
    drafts: input.drafts,
    actor: input.actor,
    repository: input.repository,
    now: input.now,
  });
  if (!saved.ok) return saved;
  yield* groupDraftItemsSteps(q, origin.id, saved.items, {
    drafts: input.drafts,
    group: true,
    started: true,
    runId: input.runId ?? null,
    now: input.now,
  });
  const items = [...saved.items];
  for (const [index, item] of saved.items.entries()) {
    const started = yield* startWorkSteps(q, {
      actor: input.actor,
      itemId: item.id,
      expectedVersion: saved.starts[index]!.version,
      now: input.now + index,
    });
    if (!started.ok) return started;
    items[index] = started.item;
  }
  return { ok: true, created: saved.created, items: savedFollowUps(items) };
}
