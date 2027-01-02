import { isAt, repositoryIdOf, type SubIssueDraft } from "../core";
import {
  delegatedLinearUserIdSteps,
  itemOwnerScopeRowSteps,
  workspaceLinearMemberSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  inheritPersonMergeSteps,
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
import {
  childRefusal,
  saveWorkSteps,
  startWorkSteps,
  type StartActor,
  type StartRefusal,
} from "../work-start";

export type FollowUpKind = "finding" | "left_for_later";

export type SaveFollowUpsInput = {
  originItemId: string;
  kind: FollowUpKind;
  key: string;
  drafts: readonly SubIssueDraft[];
  /* Invariant: Who proposes the follow-ups. Without one, the person who started the origin does. */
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
      title: draft.title.slice(0, 200),
      brief:
        draft.title.length > 200
          ? draft.title + "\n\n" + draft.description
          : draft.description || draft.title,
      acceptanceCriteria: acceptance(draft.acceptanceCriteria),
      repository: input.repository,
      idempotencyKey: `${input.key}:${index + 1}`,
      inPaws: true,
      // Why: A later draft is saved later, so the group lists the drafts in order.
      now: input.now + index,
    });
    if (!saved.ok) {
      if (items.length) throw new Error(saved.refusal.message);
      return saved;
    }
    created ||= saved.created;
    items.push(saved.item);
    starts.push(saved.start);
  }
  return { ok: true as const, created, items, starts };
}

type DraftGroupingInput = {
  drafts: readonly SubIssueDraft[];
  group: boolean;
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
    const blockers = input.drafts[index]!.blockedBy.map((earlier) => {
      const ref = items[earlier]?.id;
      if (!ref) throw new Error("Missing prerequisite for a follow-up step.");
      return { kind: ITEM_DEPENDENCY, ref };
    });
    if (blockers.length) yield* saveItemDependenciesSteps(q, item.id, blockers);
    const filed = {
      itemId: originItemId,
      sourceRef: item.id,
      identifier: item.key,
      title: item.title,
      url: null,
      started: !isAt(item, "start"),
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

export function* followUpActorSteps(
  q: Q,
  origin: WorkItemRecord,
  answeredBy?: string | null,
): Steps<StartActor | null> {
  const start = yield* workStartSteps(q, origin.id);
  const workspaceId =
    start?.workspaceId ?? (yield* itemOwnerScopeRowSteps(q, origin.id))?.workspaceId;
  if (!workspaceId) return null;
  const delegator = start ? null : yield* delegatedLinearUserIdSteps(q, origin.id);
  const candidates = [
    answeredBy,
    start ? "paws:" + (start.startedBy ?? start.proposedBy) : delegator,
  ];
  for (const id of candidates) {
    if (!id) continue;
    const member = id.startsWith("paws:")
      ? yield* workspaceMemberSteps(q, workspaceId, id.slice(5))
      : yield* workspaceLinearMemberSteps(q, workspaceId, id);
    if (workspaceMemberUsable(member)) return { workspaceId, userId: member.userId };
  }
  return null;
}

export function* saveFollowUpsSteps(q: Q, input: SaveFollowUpsInput): Steps<SaveFollowUpsResult> {
  const origin = yield* getWorkItemSteps(q, input.originItemId);
  if (!origin) return refuse("Paws has no such work.");
  const started = yield* workStartSteps(q, origin.id);
  const actor = input.actor ?? (yield* followUpActorSteps(q, origin));
  if (
    !actor ||
    (started
      ? actor.workspaceId !== started.workspaceId
      : input.kind === "finding"
        ? actor.workspaceId !== (yield* itemOwnerScopeRowSteps(q, origin.id))?.workspaceId
        : !!input.actor)
  )
    return refuse("No workspace member could take these steps.");
  const bound = yield* getWorkItemRepositorySteps(q, origin.id);
  const repository = bound ? repositoryIdOf(bound) : (started?.repository ?? null);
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
    group: false,
    runId: input.runId ?? null,
    now: input.now,
  });
  return { ok: true, created: saved.created, items: savedFollowUps(saved.items) };
}

export type SaveSplitChildrenInput = {
  originItemId: string;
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

/* Invariant: Thrown when a part can't start, so that nothing of the split is saved. */
export class SplitRefused extends Error {}

/* Why: Apply an approved native split: save each draft as child work in Paws in the parent's group, link dependencies from `blockedBy`, start each child through the core start command and record whether it started or waits for its flow. Saving and starting are keyed by the split and position, so a repeated call creates and starts nothing twice and finishes anything an earlier partial attempt left undone. */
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
  // Invariant: Moving a split child to another group must not enable automatic merging.
  const ids = saved.items.map((item) => item.id);
  yield* inheritPersonMergeSteps(q, origin, ids, input.now);
  const items = [...saved.items];
  for (const [index, item] of saved.items.entries()) {
    const started = yield* startWorkSteps(q, {
      actor: input.actor,
      itemId: item.id,
      expectedVersion: saved.starts[index]!.version,
      now: input.now + index,
    });
    if (!started.ok) throw new SplitRefused(childRefusal(item, started.refusal).message);
    items[index] = started.item;
  }
  yield* groupDraftItemsSteps(q, origin.id, items, {
    drafts: input.drafts,
    group: true,
    runId: input.runId ?? null,
    now: input.now,
  });
  return { ok: true, created: saved.created, items: savedFollowUps(items) };
}
