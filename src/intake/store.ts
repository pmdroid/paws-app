import {
  isTerminalWorkItemState,
  type DelegationState,
  type WorkBrief,
  type WorkItemProject,
  type WorkItemState,
  ulid,
} from "../core";
import {
  applyWorkItemEventSteps,
  emptyFailedAttemptsSteps,
  insertItemContinuationSteps,
  insertIntakeItemSteps,
  hydrateWebhookIntakeSteps,
  listDelegationItemsSteps,
  readActiveParentDelegationSteps,
  readDelegatedIntakeSteps,
  readUnlandedAttemptSteps,
  saveTaskBlocksSteps,
  saveWorkItemLabelsSteps,
  saveWorkItemProjectSteps,
  type Q,
  type Steps,
  type Db,
} from "../db";
import type { DependencyEdge } from "../linear";
import type { OrderNode } from "./order";

export type StoredDelegation = {
  id: string;
  linearIssueId: string;
  linearIdentifier: string;
  title: string;
  state: DelegationState;
  version: number;
};

export type StoredWorkItem = {
  id: string;
  delegationId: string;
  linearIssueId: string;
  linearIdentifier: string;
  title: string;
  state: WorkItemState;
  branchName: string;
  position: number;
  version: number;
};

export function findAcceptedIntake(
  store: Db,
  linearIssueId: string,
  taskKey: string,
): Promise<{ delegation: StoredDelegation; items: StoredWorkItem[] } | null> {
  return store.run((q) => findAcceptedIntakeSteps(q, linearIssueId, taskKey));
}

export function* findAcceptedIntakeSteps(
  q: Q,
  linearIssueId: string,
  taskKey: string,
): Steps<{ delegation: StoredDelegation; items: StoredWorkItem[] } | null> {
  const delegated = yield* readDelegatedIntakeSteps(q, linearIssueId, taskKey);
  if (delegated) {
    const items = yield* listDelegationItemsSteps(q, delegated.delegationId);
    return {
      delegation: {
        id: delegated.delegationId,
        linearIssueId,
        linearIdentifier: delegated.linearIdentifier,
        title: delegated.title,
        state: delegationState(items),
        version: 0,
      },
      items,
    };
  }
  const adopted = yield* readAdoptedParentSteps(q, linearIssueId);
  return adopted === null ? null : { delegation: adopted, items: [] };
}

/** The active delegation of a parent issue whose sub-issues each run in their own session. */
export function* readAdoptedParentSteps(
  q: Q,
  linearIssueId: string,
): Steps<StoredDelegation | null> {
  const row = yield* readActiveParentDelegationSteps(q, linearIssueId);
  return row === null
    ? null
    : {
        id: row.delegationId,
        linearIssueId: row.parentIssueId,
        linearIdentifier: row.parentIdentifier,
        title: row.title,
        state: "done",
        version: 0,
      };
}

export function* insertRunningQueueSteps(
  q: Q,
  input: {
    taskKey?: string;
    linearIssueId: string;
    identifier: string;
    title: string;
    ordered: readonly OrderNode[];
    briefs: ReadonlyMap<string, WorkBrief>;
    /** Each issue's Linear project from the intake snapshot. Missing issues keep none. */
    projects?: ReadonlyMap<string, WorkItemProject | null>;
    /** Each issue's label names from the intake snapshot, when the read included them. */
    labels?: ReadonlyMap<string, readonly string[]>;
    edges: readonly DependencyEdge[];
    now: number;
    sessionKey?: string | null;
    /** Issues whose earlier item's branch and pull request the new item takes over. */
    continuations?: ReadonlyMap<string, EarlierAttempt>;
    pendingItem?: StoredWorkItem;
  },
): Steps<{ delegation: StoredDelegation; items: StoredWorkItem[] }> {
  const delegationId = input.pendingItem?.delegationId ?? ulid(input.now);
  const items = input.ordered.map((node, position) => ({
    id: input.pendingItem?.id ?? ulid(input.now + position + 1),
    delegationId,
    linearIssueId: node.linearIssueId,
    linearIdentifier: node.identifier,
    title: node.title,
    state: "queued" as const,
    branchName:
      input.continuations?.get(node.linearIssueId)?.branchName ?? branchName(node.identifier),
    position,
    version: 0,
  }));
  const blockedIssues = new Set(items.map((item) => item.linearIssueId));
  yield* q.transaction(function* (tx) {
    for (const item of items) {
      const write = input.pendingItem ? hydrateWebhookIntakeSteps : insertIntakeItemSteps;
      yield* write(tx, {
        id: item.id,
        delegationId: item.delegationId,
        linearIssueId: item.linearIssueId,
        linearIdentifier: item.linearIdentifier,
        title: item.title,
        branchName: item.branchName,
        position: item.position,
        createdAt: input.now,
        brief: JSON.stringify(input.briefs.get(item.linearIssueId)),
        taskKey: `${input.taskKey ?? `initial:${input.linearIssueId}`}:item:${item.linearIssueId}`,
        sessionKey: input.sessionKey ?? null,
      });
      const continued = input.continuations?.get(item.linearIssueId);
      if (continued)
        yield* insertItemContinuationSteps(tx, item.id, continued.itemId, continued.branchName);
      const project = input.projects?.get(item.linearIssueId);
      if (project) yield* saveWorkItemProjectSteps(tx, item.id, project);
      const labels = input.labels?.get(item.linearIssueId);
      if (labels) yield* saveWorkItemLabelsSteps(tx, item.id, labels);
    }
    yield* saveTaskBlocksSteps(
      tx,
      items.map((item) => item.linearIssueId),
      input.edges.filter((edge) => blockedIssues.has(edge.blockedLinearIssueId)),
    );
  });
  return {
    delegation: {
      id: delegationId,
      linearIssueId: input.linearIssueId,
      linearIdentifier: input.identifier,
      title: input.title,
      state: delegationState(items),
      version: 0,
    },
    items,
  };
}

/** An earlier item of an issue that a new delegation may continue. */
export type EarlierAttempt = {
  itemId: string;
  linearIssueId: string;
  linearIdentifier: string;
  /** The branch the earlier item pushed, `paws/<key>`. */
  branchName: string;
};

/**
 * The latest earlier item of the issue that ran and did not land: its branch may hold work a
 * new delegation continues. Merged and completed items leave nothing to continue.
 */
export function* readEarlierAttemptSteps(
  q: Q,
  linearIssueId: string,
): Steps<EarlierAttempt | null> {
  const row = yield* readUnlandedAttemptSteps(q, linearIssueId);
  return row === null
    ? null
    : {
        itemId: row.id,
        linearIssueId,
        linearIdentifier: row.linearIdentifier,
        branchName: row.branchName,
      };
}

function branchName(identifier: string): string {
  return `paws/${identifier.toLowerCase()}`;
}

function delegationState(items: readonly StoredWorkItem[]): DelegationState {
  if (items.some((item) => !isTerminalWorkItemState(item.state))) return "running";
  if (items.length > 0 && items.every((item) => item.state === "cancelled")) return "cancelled";
  return "done";
}

export function* retireEmptyFailedAttemptSteps(
  q: Q,
  issueId: string,
  sessionId: string,
): Steps<void> {
  for (const id of yield* emptyFailedAttemptsSteps(q, issueId, sessionId))
    yield* applyWorkItemEventSteps(q, id, "cancel");
}
