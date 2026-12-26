import { LINEAR_PROVIDER, type SubIssueDraft } from "../core";
import {
  delegatedLinearUserIdSteps,
  itemOwnerScopeRowSteps,
  workspaceLinearMemberSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  enqueueFollowUpIssuesSteps,
  type SaveFindingGroup,
  sourceIssueOfItemSteps,
  itemVisibleWith,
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
import { saveWorkSteps, startWorkSteps, type StartActor, type StartRefusal } from "../work-start";

export type FollowUpKind = "plan" | "finding" | "left_for_later";

export type SaveFollowUpsInput = {
  previousIssues?: readonly (string | null)[] | undefined;
  answeredBy?: string | null;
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
  previousIssues?: readonly (string | null)[] | undefined;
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
    // Invariant: Retain the original position in the idempotency key after a partial delivery.
    if (input.previousIssues?.[index]) continue;
    const saved = yield* saveWorkSteps(q, {
      actor: input.actor,
      title: draft.title.slice(0, 200),
      brief:
        draft.title.length > 200
          ? draft.title + "\n\n" + draft.description
          : draft.description || draft.title,
      acceptanceCriteria: acceptance(draft.acceptanceCriteria),
      repository: input.repository,
      mode: "code",
      idempotencyKey: `${input.key}:${index + 1}`,
      // Why: A step later in the plan is saved later, so the group lists the steps in plan order.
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
  previousIssues?: readonly (string | null)[] | undefined;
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
  const positions = input.drafts.map((_, i) => i).filter((i) => !input.previousIssues?.[i]);
  const nodes = new Map(positions.map((position, i) => [position, items[i]!.id]));
  for (const [index, item] of items.entries()) {
    if (input.group) yield* setWorkGroupParentSteps(q, item.id, originItemId);
    const blockers = input.drafts[positions[index]!]!.blockedBy.map((earlier) => {
      const issue = input.previousIssues?.[earlier];
      if (issue) return { kind: LINEAR_PROVIDER, ref: issue };
      const ref = nodes.get(earlier);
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
    const local = blockers.filter((node) => node.kind === ITEM_DEPENDENCY);
    if (local.length) yield* mark(MANAGED_KINDS[1], local.map((b) => b.ref).join(","));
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
  const actor = input.actor ?? (yield* followUpActorSteps(q, origin, input.answeredBy));
  if (
    !actor ||
    (started
      ? actor.workspaceId !== started.workspaceId
      : input.kind === "finding" || !!input.actor)
  )
    return refuse("No workspace member could take these steps.");
  const bound = yield* getWorkItemRepositorySteps(q, origin.id);
  const repository = bound ? `${bound.owner}/${bound.repo}` : (started?.repository ?? null);
  const saved = yield* saveDraftItemsSteps(q, {
    previousIssues: input.previousIssues,
    key: input.key,
    drafts: input.drafts,
    actor,
    repository,
    now: input.now,
  });
  if (!saved.ok) return saved;
  const ids = saved.items.map((item) => item.id);
  if (input.kind === "plan") yield* inheritPersonMergeSteps(q, origin, ids, input.now);
  yield* groupDraftItemsSteps(q, origin.id, saved.items, {
    previousIssues: input.previousIssues,
    drafts: input.drafts,
    group: input.kind === "plan",
    started: false,
    runId: input.runId ?? null,
    now: input.now,
  });
  if (saved.created && input.kind === "finding")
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
  previousIssues?: readonly (string | null)[] | undefined;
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

/* Why: Apply an approved native split: save each draft as child work in Paws in the parent's group, link dependencies from `blockedBy`, then start each child through the core start command. Saving and starting are keyed by the split and position, so a repeated call creates and starts nothing twice and finishes anything an earlier partial attempt left undone. */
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
    previousIssues: input.previousIssues,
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
  yield* groupDraftItemsSteps(q, origin.id, saved.items, {
    previousIssues: input.previousIssues,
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

export const saveFindingGroupSteps: SaveFindingGroup = function* (
  q,
  { actor, group, items, rows, sessions, now },
) {
  const key = "finding-group:" + group.id;
  const { repository } = group;
  const saved = yield* saveWorkSteps(q, {
    actor,
    title: "Address review findings",
    repository,
    brief:
      "Open [Findings](/dashboard/findings), select Groups and find the group filed under this work key. Address its review findings.",
    mode: "code",
    idempotencyKey: key,
    now,
  });
  if (!saved.ok) throw new Error(saved.refusal.message);
  // Invariant: A proposal can link to one source. Never send another source's findings to that tracker.
  for (const row of rows) {
    for (const { itemId, sessionKey } of items.get(row.id) ?? []) {
      if (
        sessionKey !== null ||
        (sessions && !itemVisibleWith({ id: itemId, sessionKey }, sessions))
      )
        continue;
      if (
        !(yield* sourceIssueOfItemSteps(q, itemId)) ||
        (yield* workStartSteps(q, itemId))?.workspaceId !== actor.workspaceId
      )
        continue;
      const own = rows.filter((f) => items.get(f.id)?.some((i) => i.itemId === itemId));
      // Security: Helper output can mention any input in the batch, including another source.
      const draft = {
        title: "Address review findings",
        description: own.map((f) => `- ${f.path}: ${f.text}`).join("\n"),
      };
      yield* enqueueFollowUpIssuesSteps(
        q,
        itemId,
        {
          key,
          from: "finding",
          repository,
          drafts: [{ ...draft, blockedBy: [], acceptanceCriteria: [] }],
          itemIds: [saved.item.id],
        },
        now,
      );
      return saved.item.key;
    }
  }
  return saved.item.key;
};
