import { journalCaught } from "../journal";
import { isBlockerSatisfied, isTerminalWorkItemState, type DependencyEdge } from "../core";
import {
  delegationHasReconciliationWork,
  delegationHasReconciliationWorkSteps,
  enqueueOutboxOnceSteps,
  getConfirmedRemoteMergeSteps,
  itemSpecificationPresentSteps,
  latestIssueIdentifierSteps,
  listBlocksOfSteps,
  listPresentDelegationItemsSteps,
  readDependencyScopeSteps,
  readDependencySnapshotSteps,
  saveDependencySnapshotSteps,
  saveTaskBlocksSteps,
  type Q,
  type Steps,
  type DependencyIdentity,
  type DependencyItem,
  type DependencySnapshot,
  type Db,
  type ReadinessInputs,
} from "../db";
import { itemRunnerOnReleaseSteps } from "../runner-placement";
import { orderByBlocks } from "./order";
import {
  itemOrderBlockersSteps,
  itemOrderReadinessSteps,
  itemOrderTargetSteps,
} from "./item-order";
import { issueDropped } from "./scope";
import { managedBlockerSatisfiedSteps, type BlockerEvidence } from "./blocker-policy";

export type RunningDeploy = (mergeSha: string, signal?: AbortSignal) => Promise<boolean | string>;

export type RunnerReleases = (
  repository: string,
  mergeSha: string,
  signal?: AbortSignal,
) => Promise<string | null>;

type Target = { itemId: string; workspaceId: string; inputs?: ReadinessInputs };
type Item = DependencyItem;
type Identity = DependencyIdentity;
type Snapshot = DependencySnapshot;
type Scope = {
  item: Item;
  siblings: Item[];
  identity: Identity;
  token: string;
};

export type DependencyReads = {
  edges: DependencyEdge[];
  states: Map<string, string>;
  identifiers: Map<string, string>;
  evidence?: Record<string, BlockerEvidence>;
};

export type DependencyReadiness = {
  generation: number;
  readyItemIds: string[];
  heldItemIds: string[];
  cycleHeldItemIds: string[];
};

function* scopeSteps(q: Q, target: Target): Steps<Scope | null> {
  const inputs = target.inputs?.items.has(target.itemId) ? target.inputs : undefined;
  const located =
    inputs?.items.get(target.itemId)!.present ??
    (yield* itemSpecificationPresentSteps(q, target.itemId));
  if (located === null) throw new Error("Dependency workspace or task ownership changed");
  if (located === 0) return null;
  const found = inputs?.scopes.get(target.itemId);
  const row = !inputs
    ? yield* readDependencyScopeSteps(q, target.itemId, target.workspaceId)
    : found?.workspaceId === target.workspaceId && found.scope;
  if (!row) throw new Error("Dependency workspace or task ownership changed");
  const {
    delegationIssueId,
    sessionId,
    organizationId,
    clientId,
    appUserId,
    sessionGeneration,
    teamId,
    ownerActorId,
    creatorId,
    ...item
  } = row;
  const identity: Identity = {
    delegationIssueId,
    sessionId,
    organizationId,
    clientId,
    appUserId,
    sessionGeneration,
    teamId,
    ownerActorId,
    creatorId,
  };
  const siblings =
    inputs?.delegations.get(item.delegationId)?.items ??
    (yield* listPresentDelegationItemsSteps(q, item.delegationId));
  if (new Set(siblings.map((entry) => entry.linearIssueId)).size !== siblings.length)
    throw new Error("Dependency task identities are incomplete");
  return {
    item,
    siblings,
    identity,
    token: JSON.stringify([
      item.id,
      item.delegationId,
      target.workspaceId,
      {
        issueId: identity.delegationIssueId,
        sessionId: identity.sessionId,
        organizationId: identity.organizationId,
        clientId: identity.clientId,
        appUserId: identity.appUserId,
        sessionGeneration: identity.sessionGeneration,
        teamId: identity.teamId,
        ownerActorId: identity.ownerActorId,
        creatorId: identity.creatorId,
      },
      siblings.map((entry) => [entry.id, entry.linearIssueId, entry.brief]),
    ]),
  };
}

function comparableScope(token: string): unknown {
  const scope: unknown = JSON.parse(token);
  if (!Array.isArray(scope)) return scope;
  const identity: unknown = scope[3];
  if (identity === null || typeof identity !== "object" || !("sessionGeneration" in identity))
    return scope;
  return scope.with(3, { ...identity, sessionGeneration: String(identity.sessionGeneration) });
}

function sameScope(saved: string, token: string): boolean {
  return saved === token || Bun.deepEquals(comparableScope(saved), comparableScope(token), true);
}

function* snapshotSteps(q: Q, target: Target): Steps<Snapshot | null> {
  const saved = target.inputs?.items.has(target.itemId)
    ? (target.inputs.snapshots.get(target.itemId) ?? null)
    : yield* readDependencySnapshotSteps(q, target.itemId);
  if (saved && saved.workspaceId !== target.workspaceId)
    throw new Error("Dependency workspace or task ownership changed");
  return saved;
}

export async function hasPendingDelegationChanges(
  store: Db,
  delegationId: string,
): Promise<boolean> {
  return delegationHasReconciliationWork(store, delegationId);
}

export function* readyItemsSteps(q: Q, target: Target): Steps<DependencyReadiness> {
  const own = yield* itemOrderTargetSteps(q, target);
  if (own) return yield* itemOrderReadinessSteps(q, own, false);
  if (unblocked(target)) return yield* readReadyItemsSteps(q, target, false);
  return yield* q.transaction((tx) => readReadyItemsSteps(tx, target, false));
}

export function* canAdvanceItemSteps(q: Q, target: Target): Steps<boolean> {
  const own = yield* itemOrderTargetSteps(q, target);
  if (own)
    return (yield* itemOrderReadinessSteps(q, own, true)).readyItemIds.includes(target.itemId);
  if (unblocked(target)) return yield* canAdvanceSteps(q, target);
  return yield* q.transaction((tx) => canAdvanceSteps(tx, target));
}

function unblocked({ itemId, inputs }: Target): boolean {
  const issueId = inputs?.items.get(itemId)?.issueId;
  return issueId !== undefined && issueId !== null && inputs!.blocks.get(issueId)?.length === 0;
}

function* blocksOfSteps(q: Q, target: Target, issueIds: string[]) {
  const blocks = target.inputs?.blocks;
  return blocks && issueIds.every((id) => blocks.has(id))
    ? issueIds.flatMap((id) => blocks.get(id)!)
    : yield* listBlocksOfSteps(q, issueIds);
}

function* reconcilingSteps(q: Q, target: Target, delegationId: string) {
  return (
    target.inputs?.delegations.get(delegationId)?.reconciling ??
    (yield* delegationHasReconciliationWorkSteps(q, delegationId))
  );
}

function* canAdvanceSteps(q: Q, target: Target): Steps<boolean> {
  return (yield* readReadyItemsSteps(q, target, true)).readyItemIds.includes(target.itemId);
}

function* readReadyItemsSteps(
  q: Q,
  target: Target,
  includeHeld: boolean,
): Steps<DependencyReadiness> {
  const current = yield* scopeSteps(q, target);
  const saved = yield* snapshotSteps(q, target);
  if (!current)
    return {
      generation: saved?.generation ?? 0,
      readyItemIds: [],
      heldItemIds: [],
      cycleHeldItemIds: [],
    };
  const item = current.item;
  const candidate =
    !item.cancelRequested &&
    (item.state === "queued" || (includeHeld && !isTerminalWorkItemState(item.state)));
  const held = (): DependencyReadiness => ({
    generation: saved?.generation ?? 0,
    readyItemIds: [],
    heldItemIds: candidate ? [item.id] : [],
    cycleHeldItemIds: [],
  });
  if (
    !saved ||
    !sameScope(saved.scope, current.token) ||
    (yield* reconcilingSteps(q, target, item.delegationId))
  )
    return held();
  const issueIds = current.siblings.map((entry) => entry.linearIssueId);
  const blocks = yield* blocksOfSteps(q, target, issueIds);
  const owned = new Set(issueIds);
  const internal = blocks.filter((edge) => owned.has(edge.blockerLinearIssueId));
  const ordered = orderByBlocks(current.siblings, internal);
  const cycleHeld = new Set(
    ordered.ok ? [] : ordered.remaining.map((entry) => entry.linearIssueId),
  );
  const satisfied = blockerSatisfied(target, current, saved);
  const blocking = blocks.filter((edge) => edge.blockedLinearIssueId === item.linearIssueId);
  let ready = candidate && !cycleHeld.has(item.linearIssueId);
  for (const edge of blocking) {
    if (!ready) break;
    ready = (yield* satisfied(q, edge.blockerLinearIssueId)) === "met";
  }
  return {
    generation: saved.generation,
    readyItemIds: ready ? [item.id] : [],
    heldItemIds: candidate && !ready ? [item.id] : [],
    cycleHeldItemIds: cycleHeld.has(item.linearIssueId) ? [item.id] : [],
  };
}

export function* itemBlockersSteps(q: Q, target: Target): Steps<string[]> {
  const own = yield* itemOrderTargetSteps(q, target);
  if (own) return (yield* itemOrderBlockersSteps(q, own)).map((blocker) => blocker.key);
  return yield* q.transaction((tx) => readItemBlockersSteps(tx, target));
}

function* readItemBlockersSteps(q: Q, target: Target): Steps<string[]> {
  const current = yield* scopeSteps(q, target);
  const saved = yield* snapshotSteps(q, target);
  if (!current || !saved) return [];
  const satisfied = blockerSatisfied(target, current, saved);
  const evidence = JSON.parse(saved.externalEvidence) as Record<string, BlockerEvidence>;
  const identifiers = new Map<string, string>(JSON.parse(saved.blockerKeys));
  const siblings = new Map(current.siblings.map((entry) => [entry.linearIssueId, entry]));
  const unmet = new Map<string, Verdict>();
  for (const edge of yield* blocksOfSteps(q, target, [current.item.linearIssueId])) {
    const verdict = yield* satisfied(q, edge.blockerLinearIssueId);
    if (verdict !== "met") unmet.set(edge.blockerLinearIssueId, verdict);
  }
  const named: string[] = [];
  for (const [id, verdict] of unmet)
    named.push(
      verdict === "deploy"
        ? evidence[id]!.reason
        : (verdict === "release" ? "waiting for a runner release with " : "") +
            (siblings.get(id)?.identifier ??
              identifiers.get(id) ??
              (yield* latestIssueIdentifierSteps(q, id)) ??
              id),
    );
  return named;
}

type Verdict = "met" | "unmet" | "release" | "deploy";

function blockerSatisfied(
  target: Target,
  current: Scope,
  saved: Snapshot,
): (q: Q, id: string) => Steps<Verdict> {
  const evidence = JSON.parse(saved.externalEvidence) as Record<string, BlockerEvidence>;
  const merged = blockerMerged(target, current, saved);
  return function* (q, id) {
    if (!(yield* merged(q, id))) return "unmet";
    const deployed = evidence[id]?.deployed;
    if (deployed !== undefined) return deployed ? "met" : "deploy";
    const release = evidence[id]?.release;
    if (release === undefined) return "met";
    return release !== null && (yield* itemRunnerOnReleaseSteps(q, target.itemId, release))
      ? "met"
      : "release";
  };
}

function blockerMerged(
  target: Target,
  current: Scope,
  saved: Snapshot,
): (q: Q, id: string) => Steps<boolean> {
  const states = new Map<string, string>(JSON.parse(saved.blockerStates));
  const byId = new Map(current.siblings.map((entry) => [entry.linearIssueId, entry]));
  return function* (q, id) {
    if (issueDropped(states.get(id))) return true;
    const blocker = byId.get(id);
    if (!blocker)
      return yield* managedBlockerSatisfiedSteps(q, target, id, states.get(id) === "completed");
    if (blocker.cancelRequested || blocker.state === "cancelled") return false;
    if (blocker.state === "manual") return states.get(id) === "completed";
    const mergeSha = target.inputs?.merges.has(blocker.id)
      ? target.inputs.merges.get(blocker.id)!
      : ((yield* getConfirmedRemoteMergeSteps(q, blocker.id))?.mergeSha ?? null);
    return (
      isBlockerSatisfied({ ...blocker, mergeSha }) ||
      (blocker.delivery === "merge" &&
        blocker.state === "completed" &&
        states.get(id) === "completed")
    );
  };
}

export function* recordItemDependenciesSteps(
  q: Q,
  input: Target & { expectedGeneration: number },
  reads: DependencyReads,
): Steps<DependencyReadiness> {
  return yield* q.transaction((tx) => writeItemDependenciesSteps(tx, input, reads, null));
}

export function* itemDependenciesCurrentSteps(q: Q, target: Target): Steps<boolean> {
  try {
    const current = yield* scopeSteps(q, target);
    const saved = yield* snapshotSteps(q, target);
    return current !== null && saved !== null && sameScope(saved.scope, current.token);
  } catch (caughtError1) {
    journalCaught(caughtError1, "dependencies.itemDependenciesCurrent.scope", target.itemId);
    return false;
  }
}

function* writeItemDependenciesSteps(
  q: Q,
  input: Target & { expectedGeneration: number },
  reads: DependencyReads,
  token: string | null,
): Steps<DependencyReadiness> {
  const { itemId, workspaceId, expectedGeneration } = input;
  const target = { itemId, workspaceId };
  const { edges, states, identifiers, evidence } = reads;
  const current = yield* scopeSteps(q, target);
  if (
    !current ||
    (token !== null && current.token !== token) ||
    ((yield* snapshotSteps(q, target))?.generation ?? 0) !== expectedGeneration
  )
    throw new Error("Dependency snapshot changed");
  yield* q.transaction((tx) => saveTaskBlocksSteps(tx, [current.item.linearIssueId], edges));
  yield* saveDependencySnapshotSteps(q, {
    itemId,
    workspaceId,
    generation: expectedGeneration + 1,
    scope: current.token,
    blockerStates: JSON.stringify([...states]),
    blockerKeys: JSON.stringify([...identifiers]),
    externalEvidence: JSON.stringify(evidence ?? {}),
  });
  const waiting = [...states]
    .filter(([, state]) => state !== "completed" && !issueDropped(state))
    .map(([id]) => identifiers.get(id) ?? id)
    .sort();
  if (waiting.length && current.item.state === "queued")
    yield* q.transaction((tx) =>
      enqueueOutboxOnceSteps(tx, {
        target: "linear",
        op: "activity",
        orderingKey: current.identity.sessionId,
        idempotencyKey: `waiting:${itemId}:${waiting.join(",")}`,
        payload: {
          sessionId: current.identity.sessionId,
          kind: "thought",
          body: `Waiting for ${waiting.join(", ")} before starting.`,
        },
        now: Date.now(),
      }),
    );
  return yield* readyItemsSteps(q, target);
}
