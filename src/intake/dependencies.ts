import { journalCaught } from "../journal";
import { isBlockerSatisfied, isTerminalWorkItemState } from "../core";
import {
  delegationHasItemWithoutSnapshot,
  delegationHasReconciliationWork,
  delegationHasReconciliationWorkSteps,
  enqueueOutboxOnceSteps,
  getConfirmedRemoteMergeSteps,
  getWorkItemRepositorySteps,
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
import type { DependencyEdge, LinearIssueLifecycle, TrackerAdapter } from "../linear";
import { itemRunnerOnReleaseSteps } from "../runner-placement";
import { orderByBlocks } from "./order";
import {
  itemOrderBlockersSteps,
  itemOrderReadinessSteps,
  itemOrderTargetSteps,
} from "./item-order";
import { issueDropped } from "./scope";
import {
  managedBlockerItemSteps,
  managedBlockerSatisfiedSteps,
  type BlockerEvidence,
} from "./blocker-policy";

const RELEASE_LABEL = "needs runner release";
const DEPLOY_LABEL = "needs deploy";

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

export async function delegationSnapshotsComplete(
  store: Db,
  delegationId: string,
): Promise<boolean> {
  return !(await delegationHasItemWithoutSnapshot(store, delegationId));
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

function* blockerMergeSteps(q: Q, target: Target, current: Scope, id: string) {
  const sibling = current.siblings.find((entry) => entry.linearIssueId === id);
  if (!sibling) {
    const managed = yield* managedBlockerItemSteps(q, target, id);
    const { mergeSha, repository } = managed ?? {};
    return mergeSha && repository ? { repository, mergeSha } : null;
  }
  const mergeSha = (yield* getConfirmedRemoteMergeSteps(q, sibling.id))?.mergeSha;
  const binding = yield* getWorkItemRepositorySteps(q, sibling.id);
  return mergeSha && binding ? { repository: `${binding.owner}/${binding.repo}`, mergeSha } : null;
}

function blockerMerged(
  target: Target,
  current: Scope,
  saved: Snapshot,
): (q: Q, id: string) => Steps<boolean> {
  const states = new Map<string, string>(JSON.parse(saved.blockerStates));
  const byId = new Map(current.siblings.map((entry) => [entry.linearIssueId, entry]));
  return function* (q, id) {
    // A blocker cancelled in Linear no longer blocks, the same as a completed one.
    if (issueDropped(states.get(id))) return true;
    const blocker = byId.get(id);
    // A blocker outside the delegation follows its Paws work, or its Linear state without any.
    if (!blocker)
      return yield* managedBlockerSatisfiedSteps(q, target, id, states.get(id) === "completed");
    if (blocker.cancelRequested || blocker.state === "cancelled") return false;
    if (blocker.state === "manual") return states.get(id) === "completed";
    const mergeSha = target.inputs?.merges.has(blocker.id)
      ? target.inputs.merges.get(blocker.id)!
      : ((yield* getConfirmedRemoteMergeSteps(q, blocker.id))?.mergeSha ?? null);
    return (
      isBlockerSatisfied({ ...blocker, mergeSha }) ||
      (blocker.state === "completed" && states.get(id) === "completed")
    );
  };
}

export async function syncItemDependencies(
  store: Db,
  input: Target & {
    expectedGeneration: number;
    tracker: Pick<TrackerAdapter, "listDeps">;
    lifecycle: Pick<LinearIssueLifecycle, "inspect">;
    releases?: RunnerReleases;
    deployed?: RunningDeploy;
    signal?: AbortSignal;
  },
): Promise<DependencyReadiness> {
  const {
    itemId,
    workspaceId,
    expectedGeneration,
    tracker,
    lifecycle,
    releases,
    deployed,
    signal,
  } = input;
  const target = { itemId, workspaceId };
  if (
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 0 ||
    expectedGeneration === Number.MAX_SAFE_INTEGER
  )
    throw new Error("Invalid dependency snapshot generation");
  const initial = await store.run((q) => scopeSteps(q, target));
  if (!initial) throw new Error("Dependency workspace or task ownership changed");
  if (((await store.run((q) => snapshotSteps(q, target)))?.generation ?? 0) !== expectedGeneration)
    throw new Error("Dependency snapshot changed");
  const issueIds = new Set(initial.siblings.map((item) => item.linearIssueId));
  const edges = new Map<string, DependencyEdge>();
  for (const id of new Set([initial.identity.delegationIssueId, ...issueIds])) {
    signal?.throwIfAborted();
    for (const edge of await tracker.listDeps(id)) {
      if (
        typeof edge.blockerLinearIssueId !== "string" ||
        !edge.blockerLinearIssueId ||
        typeof edge.blockedLinearIssueId !== "string" ||
        !edge.blockedLinearIssueId
      )
        throw new Error("Linear returned an invalid dependency");
      if (edge.blockedLinearIssueId === initial.item.linearIssueId)
        edges.set(JSON.stringify([edge.blockerLinearIssueId, edge.blockedLinearIssueId]), {
          blockerLinearIssueId: edge.blockerLinearIssueId,
          blockedLinearIssueId: edge.blockedLinearIssueId,
        });
    }
  }
  const states = new Map<string, string>();
  const identifiers = new Map<string, string>();
  const evidence: Record<string, BlockerEvidence> = {};
  for (const id of new Set([...edges.values()].map((edge) => edge.blockerLinearIssueId))) {
    signal?.throwIfAborted();
    const issue = await lifecycle.inspect(id, { signal });
    if (issue.id !== id || typeof issue.stateType !== "string" || !issue.stateType)
      throw new Error("Linear returned another dependency issue");
    states.set(id, issue.stateType);
    identifiers.set(id, issue.identifier ?? id);
    const labelled = (name: string) =>
      issue.stateType !== "canceled" && issue.labels?.some((label) => label.toLowerCase() === name);
    if (labelled(RELEASE_LABEL)) {
      const merge = await store.run((q) => blockerMergeSteps(q, target, initial, id));
      const release =
        merge && releases ? await releases(merge.repository, merge.mergeSha, signal) : null;
      const reason = `waiting for a runner release with ${identifiers.get(id)}`;
      evidence[id] = { satisfied: release !== null, reason, checkedAt: Date.now(), release };
    } else if (labelled(DEPLOY_LABEL)) {
      const merge = await store.run((q) => blockerMergeSteps(q, target, initial, id));
      const found = !merge
        ? "the merge commit is unknown"
        : deployed
          ? await deployed(merge.mergeSha, signal)
          : "the running revision is unknown";
      const reason =
        `waiting for the ${identifiers.get(id)} fix to be deployed` +
        (typeof found === "string" ? `; the deploy can't be checked: ${found}` : "");
      evidence[id] = {
        satisfied: found === true,
        reason,
        checkedAt: Date.now(),
        deployed: found === true,
      };
    }
  }
  signal?.throwIfAborted();
  return store.transaction((q) =>
    writeItemDependenciesSteps(
      q,
      { ...target, expectedGeneration },
      { edges: [...edges.values()], states, identifiers, evidence },
      initial.token,
    ),
  );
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
