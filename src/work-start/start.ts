import { randomUUID } from "node:crypto";
import {
  CODE_NEEDS_REPOSITORY,
  isLocalRepository,
  isTerminalWorkItemState,
  isUniqueViolation,
  PROPOSED_PRIORITIES,
  repositoryIdOf,
  ulid,
  type BlockerHold,
  type IssueRef,
  type ProposedPriority,
  type RepositoryBinding,
  type WorkBrief,
} from "../core";
import {
  applyWorkItemEventSteps,
  approveProposedWorkSteps,
  bindWorkItemRepositorySteps,
  connectedRepositoriesSteps,
  connectedRepositorySteps,
  FORM_KEY,
  getWorkItemSteps,
  insertProposedWorkSteps,
  listLocalRepositoriesSteps,
  listWorkGroupChildrenSteps,
  markWorkStartedSteps,
  openFlowSteps,
  reviseProposedWorkSteps,
  storedWorkspaceModeSteps,
  workspaceMemberSteps,
  claimProposedWorkSteps,
  mcpStartRequestSteps,
  resolveMcpStartRequestSteps,
  workStartForKeySteps,
  workStartSteps,
  askWorkIssueSteps,
  sayWorkIssueSteps,
  stopWorkIssueSteps,
  workIssueSteps,
  workItemParentSteps,
  trackerLabel,
  WorkItemChangedError,
  WorkStartKeyTakenError,
  issuesClosedSinceSteps,
  listItemBlockerNodesSteps,
  lockIssueBlockerSteps,
  lockWorkItemStateSteps,
  saveItemDependenciesSteps,
  saveItemSchedulingSteps,
  type Db,
  type ProposedWorkScope,
  type Q,
  type Steps,
  type WorkItemRecord,
  type WorkStartRecord,
} from "../db";
import {
  beginFlowSteps,
  flowElsewhereSteps,
  flowFrontSteps,
  handedAgainSteps,
  issueChangedSteps,
} from "../issue-flows";
import { canStartWork } from "../workspace";
import type { StartWait } from "./waits";

export type StartRefusal = {
  reason:
    | "invalid"
    | "actor"
    | "repository"
    | "not_found"
    | "not_proposed"
    | "approval"
    | "changed"
    | "flow"
    | "issue";
  message: string;
};

export type StartActor = { workspaceId: string; userId: string };

export type SaveWorkInput = {
  actor: StartActor;
  title: string;
  brief: string;
  acceptanceCriteria?: string | null;
  repository?: string | null;
  source?: IssueRef | null;
  closingLine?: string;

  sourceScope?: ProposedWorkScope & { leadUserId: string | null };
  sourceInstance?: string;
  sourceBlockers?: {
    issues: readonly { externalId: string; key?: string; hold: BlockerHold | null }[];
    readAt: number;
  };
  idempotencyKey: string;
  /* Why: Refuse instead of returning an existing item saved under the same key. */
  createOnly?: boolean;
  needsApproval?: boolean;
  proposedPriority?: ProposedPriority | null;
  /* Invariant: Part of other work, so it stays in Paws and gets no tracker issue. */
  inPaws?: boolean;
  now?: number;
};

export type SavedWork = { item: WorkItemRecord; start: WorkStartRecord };

export type SaveWorkResult =
  | ({ ok: true; created: boolean } & SavedWork)
  | { ok: false; refusal: StartRefusal };

export type StartWorkInput = {
  actor: StartActor;
  itemId: string;
  expectedVersion?: number;
  fromDashboardProposals?: boolean;
  /* Security: Only the run of the work's flow names itself, once it has come to the agent. */
  flow?: { run: string; content: string };
  /* Invariant: Only the search for a place, which found no tracker for this work, says so. */
  withoutIssue?: true;
  now?: number;
};

export type StartWorkResult =
  | ({ ok: true; started: boolean; waits?: never } & SavedWork)
  /* Invariant: The start counts, and the agent begins by itself once this is over. */
  | ({ ok: true; started: false; waits: StartWait } & SavedWork)
  | { ok: false; refusal: StartRefusal };

/* Security: The kinds of saved work that a member's Start in the dashboard approves: a person's proposal or form, a scheduled run and a plugin's report of a failure. Any other kind, such as work added through MCP, needs its own approval first. */
const START_APPROVES = ["proposal:", FORM_KEY, "schedule:", "signal:"];

const MAX_TITLE = 200;
const MAX_KEY = 200;
const REPOSITORY = /^(?:[a-z0-9_.-]+\/[a-z0-9_.-]+|local:[0-9A-HJKMNP-TV-Z]{26})$/i;

const refuse = (reason: StartRefusal["reason"], message: string) =>
  ({ ok: false, refusal: { reason, message } }) as const;

export function* actorRefusalSteps(q: Q, actor: StartActor): Steps<StartRefusal | null> {
  const member = yield* workspaceMemberSteps(q, actor.workspaceId, actor.userId);
  const eligibility = canStartWork(member);
  return eligibility.allowed ? null : { reason: "actor", message: eligibility.reason };
}

/* Why: A connected Paws asks for the repository after the start. A local one with no repository has none to offer, so its work could never go on. */
export function* missingRepositorySteps(q: Q, workspaceId: string): Steps<string | null> {
  if ((yield* storedWorkspaceModeSteps(q)) !== "local") return null;
  const repositories = yield* connectedRepositoriesSteps(q, workspaceId);
  if (repositories.length > 0) return null;
  const folders = yield* listLocalRepositoriesSteps(q, workspaceId);
  return folders.length === 0 ? CODE_NEEDS_REPOSITORY : null;
}

function* repositoryCheckSteps(
  q: Q,
  workspaceId: string,
  repository: string | null,
): Steps<{ ok: true; binding: RepositoryBinding | null } | { ok: false; refusal: StartRefusal }> {
  if (repository === null) {
    const refusal = yield* missingRepositorySteps(q, workspaceId);
    return refusal === null ? { ok: true, binding: null } : refuse("repository", refusal);
  }
  const binding = yield* connectedRepositorySteps(q, workspaceId, repository);
  if (binding !== null) return { ok: true, binding };
  return refuse(
    "repository",
    isLocalRepository(repository)
      ? "This folder is not registered in Paws. Choose another one."
      : `${repository} is not a repository this workspace has connected.`,
  );
}

export function workBrief(
  itemId: string,
  input: Pick<
    SaveWorkInput,
    "title" | "brief" | "acceptanceCriteria" | "source" | "closingLine"
  > & {
    sourceName?: string | null;
  },
): WorkBrief {
  return {
    issue: {
      source: input.source?.provider ?? null,
      ...(input.sourceName ? { sourceName: input.sourceName } : {}),
      issueId: input.source?.externalId ?? itemId,
      identifier: input.source?.key ?? itemId,
      title: input.title.trim(),
      description: input.brief.trim(),
      acceptanceCriteria: input.acceptanceCriteria?.trim() || null,
    },
    epic: null,
    ...(input.closingLine ? { closingLine: input.closingLine } : {}),
  };
}

function invalidSave(input: SaveWorkInput): StartRefusal | null {
  if (input.title.trim().length === 0) return { reason: "invalid", message: "Add a title." };
  if (input.title.trim().length > MAX_TITLE)
    return { reason: "invalid", message: `Keep the title under ${MAX_TITLE} characters.` };
  if (input.brief.trim().length === 0)
    return { reason: "invalid", message: "Describe the work in the brief." };
  if (input.idempotencyKey.length === 0 || input.idempotencyKey.length > MAX_KEY)
    return { reason: "invalid", message: "The request has no usable idempotency key." };
  if (
    input.proposedPriority !== undefined &&
    input.proposedPriority !== null &&
    !(PROPOSED_PRIORITIES as readonly string[]).includes(input.proposedPriority)
  )
    return {
      reason: "invalid",
      message: "Priority must be high, normal or low, or null for normal.",
    };
  if (input.repository && !REPOSITORY.test(input.repository))
    return { reason: "invalid", message: "Name the repository as owner/repo." };
  return null;
}

export function* saveWorkSteps(q: Q, input: SaveWorkInput): Steps<SaveWorkResult> {
  const invalid = invalidSave(input);
  if (invalid) return { ok: false, refusal: invalid };
  const actor = yield* actorRefusalSteps(q, input.actor);
  if (actor) return { ok: false, refusal: actor };
  const existing = yield* workStartForKeySteps(q, input.actor.workspaceId, input.idempotencyKey);
  if (existing) {
    if (input.createOnly)
      return refuse("changed", "Another work item already uses this request key.");
    const item = yield* getWorkItemSteps(q, existing.itemId);
    if (item) return { ok: true, created: false, item, start: existing };
  }
  const repository = input.repository ?? null;
  const checked = yield* repositoryCheckSteps(q, input.actor.workspaceId, repository);
  if (!checked.ok) return checked;
  const now = input.now ?? Date.now();
  const itemId = ulid(now);
  const saved = yield* insertProposedWorkSteps(q, {
    itemId,
    workspaceId: input.actor.workspaceId,
    idempotencyKey: input.idempotencyKey,
    title: input.title.trim(),
    brief: workBrief(itemId, {
      ...input,
      sourceName: trackerLabel(q, { issue: input.source ?? null }),
    }),
    repository: checked.binding ? repositoryIdOf(checked.binding) : null,
    issue: input.source ?? null,
    issueInstance: input.sourceInstance ?? null,
    scope: input.sourceScope,
    needsApproval: input.needsApproval === true,
    proposedBy: input.actor.userId,
    proposedPriority: input.proposedPriority ?? null,
    inPaws: input.inPaws === true,
    now,
  });
  if (input.sourceScope?.leadUserId)
    yield* saveSourceLeadSteps(q, input.actor.workspaceId, itemId, input.sourceScope);
  if (input.source && input.sourceInstance && input.sourceBlockers)
    yield* saveSourceBlockersSteps(q, itemId, {
      ...input.sourceBlockers,
      provider: input.source.provider,
      instance: input.sourceInstance,
    });
  return { ok: true, created: true, ...saved };
}

export function* saveSourceLeadSteps(
  q: Q,
  workspaceId: string,
  itemId: string,
  scope: NonNullable<SaveWorkInput["sourceScope"]>,
): Steps<void> {
  const lead = scope.leadUserId
    ? yield* workspaceMemberSteps(q, workspaceId, scope.leadUserId)
    : null;
  yield* saveItemSchedulingSteps(q, {
    itemId,
    projectId: scope.project?.id ?? null,
    projectKnown: 1,
    priority: 0,
    paths: null,
    projectLeadId: lead?.linearUserId ?? null,
    replaceLead: 1,
  });
}

export function* saveSourceBlockersSteps(
  q: Q,
  itemId: string,
  blockers: NonNullable<SaveWorkInput["sourceBlockers"]> & { provider: string; instance: string },
): Steps<void> {
  const nodes = blockers.issues
    .toSorted((a, b) => (a.externalId < b.externalId ? -1 : 1))
    .map(({ externalId, ...rest }) => ({ kind: blockers.provider, ref: externalId, ...rest }));
  for (const node of nodes) yield* lockIssueBlockerSteps(q, node);
  const closed = yield* issuesClosedSinceSteps(q, {
    instance: blockers.instance,
    externalIds: nodes.map((node) => node.ref),
    since: blockers.readAt,
  });
  const stored = yield* listItemBlockerNodesSteps(q, { id: itemId });
  const others = stored.filter((node) => node.kind !== blockers.provider);
  const metBefore = new Map(
    stored
      .filter((node) => node.kind === blockers.provider)
      .map((node) => [`${node.ref}:${node.hold}`, node.holdMet]),
  );
  yield* saveItemDependenciesSteps(q, itemId, [
    ...others,
    ...nodes.flatMap(({ hold, ...node }) => {
      if (hold) return [{ ...node, hold, holdMet: metBefore.get(`${node.ref}:${hold}`) ?? null }];
      return closed.has(node.ref) ? [] : [node];
    }),
  ]);
}

function* savedWorkSteps(q: Q, workspaceId: string, itemId: string): Steps<SavedWork | null> {
  const start = yield* workStartSteps(q, itemId);
  if (start === null || start.workspaceId !== workspaceId) return null;
  const item = yield* getWorkItemSteps(q, itemId);
  return item ? { item, start } : null;
}

/* Why: Changing, dismissing or directly starting a proposal ends any pending MCP start request on it. The requester or an admin is recorded as deciding it; otherwise it is a system resolution with no decider, as decisionCheckSteps reserves start decisions to them. */
function* resolveSupersededStartRequestSteps(
  q: Q,
  input: {
    actor: StartActor;
    itemId: string;
    resolution: "changed" | "dismissed" | "started";
    now: number;
  },
): Steps<void> {
  const request = yield* mcpStartRequestSteps(q, input.itemId);
  if (request === null || request.resolution !== null) return;
  const member =
    request.userId === input.actor.userId
      ? null
      : yield* workspaceMemberSteps(q, input.actor.workspaceId, input.actor.userId);
  const resolvedBy =
    request.userId === input.actor.userId || member?.role === "admin" ? input.actor.userId : null;
  yield* resolveMcpStartRequestSteps(q, {
    itemId: input.itemId,
    resolution: input.resolution,
    resolvedBy,
    now: input.now,
  });
}

/* Why: Starting work that waits for its flow is the way on when the agent could not start, as `handedAgainSteps` says. Gives
 * the run that it waits for, or null. */
export function* startAgainSteps(
  q: Q,
  actor: StartActor,
  itemId: string,
  now: number,
): Steps<string | null> {
  const usable = function* (tx: Q, userId: string): Steps<boolean> {
    return (yield* actorRefusalSteps(tx, { ...actor, userId })) === null;
  };
  return yield* handedAgainSteps(q, itemId, actor.userId, usable, now);
}

/* Invariant: Start a proposed work item: check the caller, the approval where one is needed, the repository, and that the request did not change since it was approved. Then give the item its session, make the caller its owner and queue it, exactly once. A second start returns the started item. */
/* Invariant: The sub-issues that wait together with this work. One that was closed meanwhile or still needs an approval isn't
 * among them, and neither is one that waits for a flow of its own. */
export function* waitingChildrenSteps(q: Q, itemId: string): Steps<WorkItemRecord[]> {
  const waiting: WorkItemRecord[] = [];
  for (const { id, state } of yield* listWorkGroupChildrenSteps(q, itemId)) {
    if (state !== "proposed") continue;
    const item = yield* getWorkItemSteps(q, id);
    const start = yield* workStartSteps(q, id);
    if (!item || !start || (yield* openFlowSteps(q, id))) continue;
    if (start.needsApproval && start.approvedVersion !== start.version) continue;
    waiting.push(item);
  }
  return waiting;
}

class ChildRefused extends Error {
  constructor(readonly refusal: StartRefusal) {
    super(refusal.message);
  }
}

/* Why: The reason shows up where the whole work was started, so it says which part it is about. */
export const childRefusal = (child: WorkItemRecord, refusal: StartRefusal): StartRefusal => ({
  ...refusal,
  message: `${child.issue?.key ?? child.key} can't start. ${refusal.message}`,
});

/* Invariant: Starts the work together with the sub-issues that wait for it, or nothing. Each has a flow of its own, and one that
 * waits for its flow doesn't hold up the others. */
export function* startWorkSteps(q: Q, input: StartWorkInput): Steps<StartWorkResult> {
  const { actor, itemId } = input;
  try {
    return yield* q.transaction(function* (tx): Steps<StartWorkResult> {
      const own = yield* startOwnSteps(tx, input);
      if (!own.ok || !own.started) return own;
      const now = input.now ?? Date.now();
      for (const child of yield* waitingChildrenSteps(tx, itemId)) {
        const started = yield* startWorkSteps(tx, { actor, itemId: child.id, now });
        if (!started.ok) throw new ChildRefused(childRefusal(child, started.refusal));
      }
      return own;
    });
  } catch (error) {
    if (!(error instanceof ChildRefused)) throw error;
    return { ok: false, refusal: error.refusal };
  }
}

const BEING_MADE = "Paws is creating the tracker issue right now. Try again in a moment.";

/* Why: While the tracker is asked, the text and the work must stay as they were sent. */
function* issueBeingMadeSteps(q: Q, itemId: string, now: number): Steps<boolean> {
  return ((yield* workIssueSteps(q, itemId))?.lockedUntil ?? 0) > now;
}

/* Invariant: Work that begins here gets its tracker issue before anything else of its start, because the labels and the team of the issue pick its workflow. */
function* issueComesFirstSteps(
  q: Q,
  { item, start }: SavedWork,
  input: StartWorkInput,
): Steps<boolean> {
  if (!q.newIssues || item.issue || start.inPaws || input.flow || input.withoutIssue) return false;
  if ((yield* openFlowSteps(q, item.id)) || (yield* workItemParentSteps(q, item.id))) return false;
  return yield* q.newIssues(q, start.workspaceId);
}

function* startOwnSteps(q: Q, input: StartWorkInput): Steps<StartWorkResult> {
  // Invariant: The lock order is the work item, then the run of its flow, then its start request.
  yield* lockWorkItemStateSteps(q, input.itemId);
  const saved = yield* savedWorkSteps(q, input.actor.workspaceId, input.itemId);
  if (saved === null) return refuse("not_found", "Paws has no such work in this workspace.");
  if (saved.start.startedAt !== null) {
    if (input.fromDashboardProposals)
      yield* resolveSupersededStartRequestSteps(q, {
        actor: input.actor,
        itemId: saved.start.itemId,
        resolution: "started",
        now: input.now ?? Date.now(),
      });
    return { ok: true, started: false, ...saved };
  }
  if (saved.item.state !== "proposed")
    return refuse(
      "not_proposed",
      isTerminalWorkItemState(saved.item.state)
        ? "This work was closed before it started."
        : "This work is not waiting to start.",
    );
  const actor = yield* actorRefusalSteps(q, input.actor);
  if (actor) return { ok: false, refusal: actor };
  const { start } = saved;
  if (input.expectedVersion !== undefined && input.expectedVersion !== start.version)
    return refuse("changed", "The work changed after you looked at it. Check it again first.");
  const checked = yield* repositoryCheckSteps(q, input.actor.workspaceId, start.repository);
  if (!checked.ok) return checked;
  const now = input.now ?? Date.now();
  const issueFirst = yield* issueComesFirstSteps(q, saved, input);
  if (issueFirst && (yield* workIssueSteps(q, start.itemId))?.state === "uncertain")
    return refuse(
      "issue",
      "The tracker may have made an issue for this work, and Paws can't find it. Open the work to name that issue, or to have a new one made.",
    );
  const front = issueFirst ? null : yield* flowFrontSteps(q, saved, input.flow);
  if (front?.kind === "refused") return refuse("flow", front.message);
  if (start.needsApproval && start.approvedVersion !== start.version) {
    if (
      input.fromDashboardProposals &&
      START_APPROVES.some((kind) => start.idempotencyKey.startsWith(kind))
    ) {
      const approved = yield* approveProposedWorkSteps(q, {
        itemId: start.itemId,
        approvedBy: input.actor.userId,
        version: start.version,
        now,
      });
      if (!approved)
        return refuse("changed", "The work changed after you looked at it. Check it again first.");
    } else if (start.approvedVersion !== null) {
      return refuse("changed", "The work changed after it was approved. It needs a new approval.");
    } else {
      return refuse("approval", "This work waits for an approval before it starts.");
    }
  }
  const resolved = () =>
    resolveSupersededStartRequestSteps(q, {
      ...{ actor: input.actor, itemId: start.itemId, resolution: "started" as const, now },
    });
  if (front === null) {
    const { itemId, workspaceId, version } = start;
    const startedBy = input.actor.userId;
    const ask = { itemId, workspaceId, startedBy, version, requestId: randomUUID() };
    yield* askWorkIssueSteps(q, ask, now);
    if (input.fromDashboardProposals) yield* resolved();
    return { ok: true, started: false, waits: { issue: true }, ...saved };
  }
  if (saved.item.issue) yield* sayWorkIssueSteps(q, start.itemId, null, now);
  if (front.kind === "again") {
    yield* startAgainSteps(q, input.actor, start.itemId, now);
    return { ok: true, started: false, waits: { run: front.run }, ...saved };
  }
  if (front.kind === "take" && !front.first) {
    const { userId } = input.actor;
    const run = yield* beginFlowSteps(q, saved, front.flow, { userId, first: false }, now);
    if (input.fromDashboardProposals) yield* resolved();
    return { ok: true, started: false, waits: { run }, ...saved };
  }
  const marked = yield* markWorkStartedSteps(q, {
    brief: saved.item.brief,
    itemId: start.itemId,
    version: start.version,
    startedBy: input.actor.userId,
    sessionId: ulid(now),
    now,
  });
  if (!marked) {
    const latest = yield* savedWorkSteps(q, input.actor.workspaceId, input.itemId);
    if (latest?.start.startedAt != null) return { ok: true, started: false, ...latest };
    return refuse("changed", "The work changed while it was being started. Check it again.");
  }
  if (front.kind === "take")
    yield* beginFlowSteps(q, saved, front.flow, { userId: input.actor.userId, first: true }, now);
  if (checked.binding) yield* bindWorkItemRepositorySteps(q, start.itemId, checked.binding);
  const item = yield* applyWorkItemEventSteps(q, start.itemId, "work_started", { now });
  if (input.fromDashboardProposals) yield* resolved();

  return { ok: true, started: true, item, start: (yield* workStartSteps(q, start.itemId))! };
}

class SaveAndStartRefused extends Error {
  constructor(readonly result: Extract<StartWorkResult, { ok: false }>) {
    super("saved work could not start");
  }
}

/* Invariant: `saved` is there when the work stays proposed, so a person can start it once the reason is gone. */
export type SaveAndStartResult =
  | Extract<StartWorkResult, { ok: true }>
  | { ok: false; refusal: StartRefusal; saved?: SavedWork };

export function* saveAndStartWorkSteps(q: Q, input: SaveWorkInput): Steps<SaveAndStartResult> {
  try {
    return yield* q.transaction(function* (tx): Steps<SaveAndStartResult> {
      const saved = yield* saveWorkSteps(tx, { ...input, needsApproval: false });
      if (!saved.ok) return saved;
      const { item, start } = saved;
      const started = yield* startWorkSteps(tx, {
        actor: input.actor,
        itemId: item.id,
        expectedVersion: start.version,
        ...(input.now !== undefined ? { now: input.now } : {}),
      });
      if (!started.ok && started.refusal.reason === "flow")
        return { ...started, saved: { item, start } };
      // Invariant: A new proposal that fails admission (repository or actor changed) must not commit.
      if (saved.created && !started.ok) throw new SaveAndStartRefused(started);
      return started;
    });
  } catch (error) {
    if (error instanceof SaveAndStartRefused) return error.result;
    throw error;
  }
}

export type ReviseWorkInput = {
  actor: StartActor;
  itemId: string;
  expectedVersion?: number;
  title?: string;
  brief?: string;
  acceptanceCriteria?: string | null;
  repository?: string | null;
  proposedPriority?: ProposedPriority | null;
  /* Security: Only for a person who just decided about this work in a workflow that they may use. */
  decided?: true;
  /* Invariant: The flow of the issue saves what a person approved in it, so that text is not a change of the issue. */
  byFlow?: true;
  now?: number;
};

/* Invariant: Change a proposed item before it starts. Each change is a new version of the request, so an approval given before it no longer lets the item start. */
export function* reviseWorkSteps(q: Q, input: ReviseWorkInput): Steps<StartWorkResult> {
  yield* lockWorkItemStateSteps(q, input.itemId);
  const saved = yield* savedWorkSteps(q, input.actor.workspaceId, input.itemId);
  if (saved === null) return refuse("not_found", "Paws has no such work in this workspace.");
  if (saved.item.state !== "proposed" || saved.start.startedAt !== null)
    return refuse("not_proposed", "Only work that has not started can change.");
  const now = input.now ?? Date.now();
  if (yield* issueBeingMadeSteps(q, input.itemId, now)) return refuse("issue", BEING_MADE);
  const actor = yield* actorRefusalSteps(q, input.actor);
  if (actor) return { ok: false, refusal: actor };
  const member = yield* workspaceMemberSteps(q, input.actor.workspaceId, input.actor.userId);
  const others = input.decided || member?.role === "admin";
  if (member === null || (!others && saved.start.proposedBy !== input.actor.userId))
    return refuse("actor", "Only the proposer or an admin can change this work.");
  if (input.expectedVersion !== undefined && input.expectedVersion !== saved.start.version)
    return refuse("changed", "The work changed after you looked at it. Check it again first.");
  const current = saved.item.brief?.issue;
  const next = {
    title: input.title ?? saved.item.title,
    brief: input.brief ?? current?.description ?? "",
    acceptanceCriteria:
      input.acceptanceCriteria !== undefined
        ? input.acceptanceCriteria
        : (current?.acceptanceCriteria ?? null),
    repository: input.repository !== undefined ? input.repository : saved.start.repository,
    proposedPriority:
      input.proposedPriority !== undefined
        ? input.proposedPriority
        : (saved.item.proposedPriority ?? null),
    source: saved.item.issue,
    sourceName: trackerLabel(q, saved.item),
    ...(saved.item.brief?.closingLine ? { closingLine: saved.item.brief.closingLine } : {}),
    idempotencyKey: saved.start.idempotencyKey,
    actor: input.actor,
  };
  const invalid = invalidSave(next);
  if (invalid) return { ok: false, refusal: invalid };
  let repository = saved.start.repository;
  if (next.repository !== saved.start.repository) {
    const checked = yield* repositoryCheckSteps(q, input.actor.workspaceId, next.repository);
    if (!checked.ok) return checked;
    repository = checked.binding ? repositoryIdOf(checked.binding) : null;
    const no = input.byFlow ? null : yield* flowElsewhereSteps(q, input.itemId, repository);
    if (no) return refuse("flow", no);
  }
  const expectedVersion = input.expectedVersion ?? saved.start.version;
  const changed = yield* reviseProposedWorkSteps(
    q,
    input.itemId,
    {
      title: next.title.trim(),
      brief: workBrief(input.itemId, next),
      repository,
      ...(input.proposedPriority !== undefined ? { proposedPriority: input.proposedPriority } : {}),
      ...(input.decided ? {} : { actorId: input.actor.userId }),
    },
    expectedVersion,
  );
  if (!changed) {
    const latest = yield* savedWorkSteps(q, input.actor.workspaceId, input.itemId);
    if (
      latest !== null &&
      latest.item.state === "proposed" &&
      latest.start.startedAt === null &&
      latest.start.version === expectedVersion
    ) {
      const latestMember = yield* workspaceMemberSteps(
        q,
        input.actor.workspaceId,
        input.actor.userId,
      );
      if (
        latestMember === null ||
        (!input.decided &&
          latestMember.role !== "admin" &&
          latest.start.proposedBy !== input.actor.userId)
      )
        return refuse("actor", "Only the proposer or an admin can change this work.");
    }
    return refuse("changed", "The work changed after you looked at it. Check it again first.");
  }
  const latest = (yield* savedWorkSteps(q, input.actor.workspaceId, input.itemId))!;
  yield* resolveSupersededStartRequestSteps(q, {
    actor: input.actor,
    itemId: input.itemId,
    resolution: "changed",
    now,
  });
  yield* stopWorkIssueSteps(q, input.itemId, now);
  if (!input.byFlow) yield* issueChangedSteps(q, input.itemId, now);
  return { ok: true, started: false, ...latest };
}

export function* approveWorkSteps(
  q: Q,
  input: { actor: StartActor; itemId: string; version: number; now?: number },
): Steps<StartWorkResult> {
  const saved = yield* savedWorkSteps(q, input.actor.workspaceId, input.itemId);
  if (saved === null) return refuse("not_found", "Paws has no such work in this workspace.");
  if (saved.item.state !== "proposed" || saved.start.startedAt !== null)
    return refuse("not_proposed", "Only work that has not started can be approved.");
  const actor = yield* actorRefusalSteps(q, input.actor);
  if (actor) return { ok: false, refusal: actor };
  const approved = yield* approveProposedWorkSteps(q, {
    itemId: input.itemId,
    approvedBy: input.actor.userId,
    version: input.version,
    now: input.now ?? Date.now(),
  });
  if (!approved)
    return refuse("changed", "The work changed after you looked at it. Check it again first.");
  const latest = (yield* savedWorkSteps(q, input.actor.workspaceId, input.itemId))!;
  return { ok: true, started: false, ...latest };
}

/* Invariant: Dismiss a proposed item so it never starts. It closes as cancelled with no session; a started item is stopped from its own page instead. */
export function* dismissWorkSteps(
  q: Q,
  input: {
    actor: StartActor;
    itemId: string;
    expectedVersion?: number;
    requireProposer?: boolean;
    now?: number;
  },
): Steps<StartWorkResult> {
  yield* lockWorkItemStateSteps(q, input.itemId);
  const saved = yield* savedWorkSteps(q, input.actor.workspaceId, input.itemId);
  if (saved === null) return refuse("not_found", "Paws has no such work in this workspace.");
  if (saved.item.state === "cancelled" && saved.start.startedAt === null)
    return { ok: true, started: false, ...saved };
  if (saved.item.state !== "proposed" || saved.start.startedAt !== null)
    return refuse("not_proposed", "Only work that has not started can be dismissed.");
  const now = input.now ?? Date.now();
  if (yield* issueBeingMadeSteps(q, input.itemId, now)) return refuse("issue", BEING_MADE);
  const actor = yield* actorRefusalSteps(q, input.actor);
  if (actor) return { ok: false, refusal: actor };
  if (input.requireProposer) {
    const member = yield* workspaceMemberSteps(q, input.actor.workspaceId, input.actor.userId);
    if (
      member === null ||
      (member.role !== "admin" && saved.start.proposedBy !== input.actor.userId)
    )
      return refuse("actor", "Only the proposer or an admin can dismiss this work.");
  }
  if (!(yield* claimProposedWorkSteps(q, input.itemId, input.expectedVersion)))
    return refuse("changed", "The work changed after you looked at it. Check it again first.");
  yield* stopWorkIssueSteps(q, input.itemId, now);
  const item = yield* applyWorkItemEventSteps(q, input.itemId, "cancel", { now });
  yield* resolveSupersededStartRequestSteps(q, {
    actor: input.actor,
    itemId: input.itemId,
    resolution: "dismissed",
    now,
  });
  return { ok: true, started: false, item, start: (yield* workStartSteps(q, input.itemId))! };
}

/* Invariant: Two calls with the same key, or two starts of the same item, can race. The loser's write fails; it rolls back and reads what the winner stored. */
export async function retryRacedWrite<T>(store: Db, steps: (q: Q) => Steps<T>): Promise<T> {
  try {
    return await store.transaction(steps);
  } catch (error) {
    const raced =
      error instanceof WorkStartKeyTakenError ||
      (error instanceof WorkItemChangedError && error.event === "work_started") ||
      isUniqueViolation(error);
    if (!raced) throw error;
    return await store.transaction(steps);
  }
}

export function saveWork(store: Db, input: SaveWorkInput): Promise<SaveWorkResult> {
  return retryRacedWrite(store, (q) => saveWorkSteps(q, input));
}

export function startWork(store: Db, input: StartWorkInput): Promise<StartWorkResult> {
  return retryRacedWrite(store, (q) => startWorkSteps(q, input));
}

export function saveAndStartWork(store: Db, input: SaveWorkInput): Promise<SaveAndStartResult> {
  return retryRacedWrite(store, (q) => saveAndStartWorkSteps(q, input));
}

export function reviseWork(store: Db, input: ReviseWorkInput): Promise<StartWorkResult> {
  return store.transaction((q) => reviseWorkSteps(q, input));
}

export function approveWork(
  store: Db,
  input: { actor: StartActor; itemId: string; version: number; now?: number },
): Promise<StartWorkResult> {
  return store.transaction((q) => approveWorkSteps(q, input));
}

export function dismissWork(
  store: Db,
  input: {
    actor: StartActor;
    itemId: string;
    expectedVersion?: number;
    requireProposer?: boolean;
    now?: number;
  },
): Promise<StartWorkResult> {
  return store.transaction((q) => dismissWorkSteps(q, input));
}
