import { accountLimitClearedSteps, SESSION_GRACE_MS } from "../runner-placement";
import type { RunnerAccountLimit } from "../core";
import { journal, journalCaught } from "../journal";
import { createHash } from "node:crypto";
import {
  JOB_KIND,
  holdsExecution,
  isTerminalWorkItemState,
  queueLine,
  type RepositoryBinding,
  type WorkBrief,
} from "../core";
import {
  closeExpiredRunnerLeasesSteps,
  emitJobReady,
  enqueueJobOnce,
  enqueueJobSteps,
  enqueueOutboxOnceSteps,
  cancelAdmittedJobSteps,
  cancelPendingItemJobsSteps,
  dropSchedulerAdmissionSteps,
  hotFilesSteps,
  itemLinearIdentifierSteps,
  hasLiveIssueVm,
  issueVmRunnersSteps,
  drainingRunnerIdsSteps,
  releaseParkedJobSteps,
  modelsNotProbedReason,
  latestItemIssueVmSteps,
  latestItemJobIdSteps,
  listBlocksOfSteps,
  listSchedulerAdmissionsSteps,
  lockSchedulerAdmissionSteps,
  listTaskBlocksSteps,
  mergeQueueReadyTimesSteps,
  pendingRunnerWaitsSteps,
  pendingPolicyReadJobsSteps,
  runnerNameSteps,
  releaseIdleSessionItemSteps,
  releaseIssueVmSteps,
  runnerTaskSlotsSteps,
  runPendingJobNowSteps,
  runnerFleetOccupancySteps,
  unassignedRunnerReservationsSteps,
  schedulerRunnerSlotsSteps,
  saveItemSchedulingSteps,
  saveSchedulerAdmissionSteps,
  schedulerItemsSteps,
  schedulingProjectLead,
  type SchedulerItem,
  latestCandidatePathsSteps,
  requeueOrphanedWorkSteps,
  releaseStrandedQueuedRunsSteps,
  requeueUnplacedRunsSteps,
  runnerCapacityWait,
  saveItemHoldsSteps,
  savePlacementObservationsSteps,
  listStartupPausesSteps,
  saveQueuePositionsSteps,
  savePinnedSlotsSteps,
  pinnedHoldsSteps,
  runnerPlanningSessionsSteps,
  runnerSlotMoveSteps,
  saveRunnerSlotMoveSteps,
  type Db,
  runnerRejectionsLine,
  quotaCooldownLine,
  usageLimitLine,
  usageLimitWaitsSteps,
  RUNNER_FULL,
  type ConflictProneRule,
  type ItemHold,
  listPolicyOutagesSteps,
  runnerVerdictsMissing,
  runnerVerdictsMissingLine,
  runnerVerdictsOnly,
  type ItemRunnerVerdicts,
  type RunnerVerdictsMissing,
  type ItemRunnerVerdictsOutcome,
  type QueueWaitingFor,
  type ReadinessInputs,
  type RunnerHostRefusal,
  type PinnedSlot,
  type RunnerSlotMove,
  type JobLoop,
  type Q,
  type Steps,
  repositoryKey,
  syncSteps,
} from "../db";
import { blockingIssuesSteps, readyItemsSteps, startupProbeLive } from "../intake";
import { createAdmission, type Admission as StartAdmission, type ItemAdmission } from "./admission";
import {
  itemWaitsSteps,
  overlapLine,
  postConflictHoldsSteps,
  postWaitKeepalivesSteps,
  type ItemWait,
} from "./waits";

const TICK = JOB_KIND.schedulerTick;
const RUNNER_SEEN_MS = 60_000;
const CLOSEOUT_SLOT_WAIT_MS = 30 * 60_000;
const SLOT_MOVE_EVERY_MS = 60 * 60_000;
const SKIP_JOURNAL_MS = 60 * 60_000;
export const PLANNING_PLACES = 4;
const PLANNING_OFFLINE = "Waiting for one of your runners to come online";
const VM_STARTING = "Waiting for its issue VM to start.";
const skipJournaled = new WeakMap<Db, Map<string, number>>();
const OVERFLOW_JOURNAL_MS = 60_000;
const overflowJournaled = new WeakMap<Db, Map<string, number>>();
const NO_OVERFLOW_JOURNAL_MS = 10 * 60_000;
const noOverflowJournaled = new WeakMap<Db, Map<string, number>>();
const KEEP_VM = new Error("keep the issue VM");
type Item = SchedulerItem;
type Admission = {
  itemId: string;
  repositoryKey: string;
  sessionId: string | null;
};
export type IssueVmPlacement = { runnerId: string } | { wait: string } | { prepare: true };
export type StoredSessionMove = {
  itemId: string;
  runId: string;
  agent: string;
  model: string | null;
  runnerId: string;
};
export type SchedulerOptions = {
  accountChecks?: Parameters<typeof accountLimitClearedSteps>[3];
  now?: number;
  issueVm?: (
    q: Q,
    itemId: string,
    options?: { create?: boolean },
  ) => Steps<IssueVmPlacement | null>;
  admission?: ItemAdmission;
  defaultRepository?: RepositoryBinding | null;
  admissionRepository?: (itemId: string, version: number) => RepositoryBinding | undefined;
  handoffForItem?: (q: Q, itemId: string) => Steps<string | undefined>;
  sessionFor?: (q: Q, itemId: string) => Steps<string | null>;
  onWaiting?: (itemIds: readonly string[]) => unknown;
  /**
   * Whether the item's owner has a runner they may use. False keeps the item out of the slot
   * line: no runner slot would ever be theirs, so it waits for runner setup instead. Null or
   * unset counts as true. Database work only.
   */
  ownerHasRunner?: (q: Q, itemId: string) => Steps<boolean | "no-agent-account" | null>;
  /** Queued items whose owner has no runner they may use, after every admission pass. */
  onRunnerSetup?: (itemIds: readonly string[]) => void | Promise<void>;
  onWaits?: (waits: readonly ItemWait[]) => unknown;
  itemRunners?: (q: Q, itemId: string) => Steps<ItemRunnerVerdictsOutcome | null>;
  storedSessionMove?: (q: Q, input: StoredSessionMove & { now: number }) => Steps<boolean>;
  waitingFor?: (
    verdicts: ItemRunnerVerdictsOutcome | null,
    open: boolean,
    slots: string,
  ) => QueueWaitingFor;
  onRunnerHostRefusals?: (refusals: readonly RunnerHostRefusal[], now: number) => void;
  ownerCap?: number | null;
  /** Hot files in `owner/repo` that never hold work, from `merge.parallel_files` in its paws.yaml. */
  parallelFiles?: (repository: string) => readonly string[];
  overlapHold?: boolean;
  /** How many merge-queue conflicts in how many days make a file hot. Without it nothing is hot. */
  conflictProne?: ConflictProneRule;
  log?: (line: string) => void;
};

const loggedPolicyHolds = new WeakMap<Db, Map<string, string>>();

const HOLD_LINES: Record<ItemHold["reason"], string> = {
  blocked: "blocked by another issue",
  project: "its project has not released it yet",
  reconciling: "Linear changes are still syncing",
  snapshot: "reading its dependencies from Linear",
  cap: "its owner already runs the most tasks at once",
  slot: "no free slot on any runner",
  workspace: "no Linear workspace",
  overlap: "waiting for other work that changes the same files to merge",
  paused: "new starts in its repository are paused",
};

function holdLine(hold: ItemHold): string {
  if (hold.reason === "overlap" && hold.blockers.length)
    return overlapLine(hold.blockers[0]!, hold.files ?? [], hold.start);
  if ((hold.reason === "slot" || hold.reason === "paused") && hold.blockers[0])
    return hold.blockers[0];
  return hold.reason === "blocked" && hold.blockers.length
    ? `blocked by ${hold.blockers.join(", ")}`
    : HOLD_LINES[hold.reason];
}

type Overlap = { blocker: Item; files: string[]; start?: true };

/**
 * An item that depends on the candidate, directly or through other issues, never holds it: it cannot merge
 * before the candidate does, so both would wait forever. For the same reason a candidate that
 * keeps its merge-queue place, such as one sent back for a conflict, is held only by an item
 * ahead of it in that queue: anything behind it, or not queued yet, merges after it.
 */
function* overlapGate(
  q: Q,
  now: number,
  waiters: readonly Item[],
  admissions: ReadonlySet<string>,
  conflictProne: ConflictProneRule,
  parallelFiles: SchedulerOptions["parallelFiles"],
  waiterReason: (waiter: Item) => Steps<string | null>,
  skipped: (item: Item, waiter: Item, reason: string) => void,
) {
  const hot = new Map<string, Set<string>>();
  for (const file of yield* hotFilesSteps(q, now, conflictProne)) {
    if (parallelFiles?.(file.repository).includes(file.path)) continue;
    const key = file.repository.toLowerCase();
    hot.set(key, (hot.get(key) ?? new Set()).add(file.path));
  }
  const paths = hot.size ? yield* latestCandidatePathsSteps(q) : new Map<string, string[]>();
  const blocks = new Map<string, string[]>();
  if (hot.size)
    for (const edge of yield* listTaskBlocksSteps(q))
      blocks.set(edge.blocker, [...(blocks.get(edge.blocker) ?? []), edge.blocked]);
  const places = new Map(
    (hot.size ? yield* mergeQueueReadyTimesSteps(q) : []).map((entry) => [
      entry.itemId,
      entry.readyAt,
    ]),
  );
  const stages: Partial<Record<Item["state"], number>> = { merge_queue: 0, verifying: 1 };
  const stage = (item: Item) =>
    stages[item.state] ?? (holdsExecution(item) || admissions.has(item.id) ? 2 : 3);
  const compare = (a: Item, b: Item) =>
    stage(a) - stage(b) ||
    Number(a.pullOpenedAt == null) - Number(b.pullOpenedAt == null) ||
    (a.pullOpenedAt ?? a.createdAt) - (b.pullOpenedAt ?? b.createdAt) ||
    a.id.localeCompare(b.id);
  const ordered = [...waiters].sort(compare);
  /** Whether `other` merges before `item` in the serial lane, by the order the queue uses. */
  const mergesFirst = (other: Item, item: Item): boolean => {
    const mine = places.get(item.id);
    if (mine === undefined) return true;
    const theirs = places.get(other.id);
    return theirs !== undefined && (theirs < mine || (theirs === mine && other.id < item.id));
  };
  /** Every issue that waits for `issueId`, at any depth. */
  const dependents = (issueId: string): Set<string> => {
    const found = new Set<string>();
    const next = [issueId];
    while (next.length)
      for (const blocked of blocks.get(next.pop()!) ?? [])
        if (!found.has(blocked)) {
          found.add(blocked);
          next.push(blocked);
        }
    return found;
  };
  return function* (item: Item, occupants: readonly Item[]): Steps<Overlap | null> {
    if (!item.owner || !item.repo) return null;
    const key = repositoryKey(item.owner, item.repo);
    const hotPaths = hot.get(key);
    const mine = hotPaths ? (paths.get(item.id) ?? []).filter((path) => hotPaths.has(path)) : [];
    if (!mine.length) return null;
    const waiting = dependents(item.issueId);
    const sharedWith = (other: Item): string[] => {
      if (compare(other, item) >= 0 || !other.owner || !other.repo) return [];
      if (waiting.has(other.issueId) || !mergesFirst(other, item)) return [];
      if (repositoryKey(other.owner, other.repo) !== key) return [];
      const theirs = new Set(paths.get(other.id) ?? []);
      return mine.filter((path) => theirs.has(path));
    };
    const hold = (other: Item, files: string[], start?: true): Overlap | null => {
      if (compare(other, item) < 0) return { blocker: other, files, start };
      journal(`overlap hold cycle broken: ${item.id} -> ${other.id}`);
      return null;
    };
    for (const other of occupants) {
      const shared = sharedWith(other);
      if (shared.length) return hold(other, shared);
    }
    for (const other of ordered) {
      if (compare(other, item) >= 0) break;
      const shared = sharedWith(other);
      if (!shared.length) continue;
      const reason = yield* waiterReason(other);
      if (reason) {
        skipped(item, other, reason);
        continue;
      }
      return hold(other, shared, true);
    }
    return null;
  };
}

export function schedulerPaths(paths: readonly string[]): string[] {
  if (!paths.length) return ["*"];
  return [
    ...new Set(
      paths.map((value) => {
        const path = value.trim().replace(/\/$/, "");
        if (path === "*") return path;
        if (
          !path ||
          path.startsWith("/") ||
          path.includes("\\") ||
          Array.from(path).some((character) => character.charCodeAt(0) <= 32) ||
          path.split("/").some((part) => !part || part === "." || part === "..")
        )
          throw new Error("Scheduling paths must be repository relative");
        const wildcard = Array.from(path).findIndex((character) => "*?[]{}".includes(character));
        if (wildcard < 0) return path;
        const prefix = path.slice(0, wildcard);
        const slash = prefix.lastIndexOf("/");
        return slash < 0 ? "*" : prefix.slice(0, slash) || "*";
      }),
    ),
  ].sort();
}

type SchedulingContext = {
  itemId: string;
  projectId?: string | null;
  /** Linear user id of the project lead. Unknown keeps the saved lead. */
  projectLeadId?: string | null;
  priority?: number;
  paths?: readonly string[] | null;
};

export function* saveSchedulingContextSteps(q: Q, input: SchedulingContext): Steps<void> {
  if (input.projectId != null && !input.projectId.trim()) throw new Error("Invalid Linear project");
  if (input.projectLeadId != null && !input.projectLeadId.trim())
    throw new Error("Invalid Linear project lead");
  const priority = input.priority ?? 0;
  if (!Number.isInteger(priority) || priority < 0 || priority > 4)
    throw new Error("Invalid Linear priority");
  const paths = input.paths == null ? null : schedulerPaths(input.paths);
  yield* saveItemSchedulingSteps(q, {
    itemId: input.itemId,
    projectId: input.projectId ?? null,
    projectKnown: Number(input.projectId !== undefined),
    priority,
    paths: paths === null ? null : JSON.stringify(paths),
    projectLeadId: input.projectId === null ? null : (input.projectLeadId ?? null),
    replaceLead: Number(input.projectLeadId !== undefined || input.projectId === null),
  });
}

/** Linear user id of the item's project lead as last saved from Linear, or null. */
export async function projectLeadId(store: Db, itemId: string): Promise<string | null> {
  return await schedulingProjectLead(store, itemId);
}

export function hintedPaths(brief: string | null): string[] {
  const description = brief === null ? null : (JSON.parse(brief) as WorkBrief).issue.description;
  const hints = description?.match(/^\s*paths:\s*(.+)$/gim);
  if (!hints?.length) return ["*"];
  try {
    return schedulerPaths(
      hints.flatMap((line) => line.replace(/^\s*paths:\s*/i, "").split(/[,\s]+/)),
    );
  } catch (caughtError1) {
    journalCaught(caughtError1, "scheduler.hintedPaths.schedulerPaths", null);
    return ["*"];
  }
}

type TaskSlots = {
  total: number;
  busy: number;
  open: Map<string, number>;
  capacity: Map<string, number>;
  fix: Map<string, number>;
  terms: Map<string, string>;
  openExcluding: (runId: string) => Map<string, number>;
};

function* taskSlots(q: Q, now: number): Steps<TaskSlots | null> {
  const runners = yield* runnerTaskSlotsSteps(q, now, now - RUNNER_SEEN_MS);
  if (!runners.length) return null;
  const reservations = yield* unassignedRunnerReservationsSteps(q, now, "");
  const fleet = yield* runnerFleetOccupancySteps(
    q,
    runners.map((runner) => runner.id),
    now,
  );
  const openExcluding = (runId: string) =>
    new Map(
      runners.map(({ id }) => {
        const runner = fleet.get(id)!;
        const used =
          runner.occupied -
          runner.leasedRunIds.filter((leased) => leased === runId).length +
          (runner.holderRunIds.includes(runId) ? 0 : runner.holderRunIds.length) +
          (reservations.get(id) ?? 0);
        return [id, runner.capacity - Math.min(used, runner.capacity)];
      }),
    );
  const open = openExcluding("");
  const total = runners.reduce((sum, { id }) => sum + fleet.get(id)!.capacity, 0);
  return {
    total,
    busy: total - [...open.values()].reduce((sum, free) => sum + free, 0),
    open,
    capacity: new Map(runners.map(({ id }) => [id, fleet.get(id)!.capacity])),
    fix: new Map(runners.map((runner) => [runner.id, runner.fixSlots])),
    terms: new Map(
      runners.map(({ id }) => {
        const runner = fleet.get(id)!;
        const parts = [
          `capacity=${runner.capacity}`,
          `work=${runner.occupied}`,
          `helpers=${runner.holderRunIds.length}`,
          `reservations=${reservations.get(id) ?? 0}`,
        ];
        return [id, parts.join(" ")];
      }),
    ),
    openExcluding,
  };
}

function hostRefusals(verdicts: readonly ItemRunnerVerdicts[]): RunnerHostRefusal[] {
  const runners = new Map<string, { all: boolean; refusals: Map<string, RunnerHostRefusal> }>();
  for (const { repository, agent, runners: answers } of verdicts)
    for (const answer of answers) {
      const entry = runners.get(answer.id) ?? { all: true, refusals: new Map() };
      runners.set(answer.id, entry);
      if (answer.hostConfig === null || repository === null) {
        entry.all = false;
        continue;
      }
      entry.refusals.set(`${repository}:${answer.hostConfig}`, {
        runnerId: answer.id,
        runnerName: answer.name,
        repository,
        kind: answer.hostConfig,
        agent,
      });
    }
  return [...runners.values()].flatMap((entry) => (entry.all ? [...entry.refusals.values()] : []));
}

type PinnedWait = {
  itemId: string;
  jobId: number;
  /** The pinned runner, or for unpinned merge-queue work every busy runner it may use. */
  runnerIds: readonly string[];
  closeoutSince?: number;
  accountLimits?: readonly RunnerAccountLimit[] | undefined;
};

/**
 * Items whose resume or reverify job waits for a runner slot. A wait for the runner its run is
 * pinned to holds that runner's next free slot. A wait on an offline pinned runner, or one past
 * its hold, holds nothing: placement then may move the run. Merge-queue work that is not pinned,
 * such as a re-verify that only runs the checks and the review, holds the next slot that frees on
 * any of the runners it waits for.
 */
function* pinnedWaits(q: Q, now: number): Steps<PinnedWait[]> {
  return (yield* pendingRunnerWaitsSteps(q, now - RUNNER_SEEN_MS)).flatMap(
    ({ payload, runnerId, online, merging, verifying, ...wait }): PinnedWait[] => {
      const capacity = runnerCapacityWait(JSON.parse(payload));
      if (!capacity || now - capacity.since >= (capacity.holdMs ?? Infinity)) return [];
      const entry = { ...wait, accountLimits: capacity.accountLimits };
      if (
        verifying &&
        !merging &&
        capacity.runnerIds.length &&
        now - capacity.since < CLOSEOUT_SLOT_WAIT_MS
      )
        return [{ ...entry, runnerIds: capacity.runnerIds, closeoutSince: capacity.since }];
      const pinned = online && runnerId !== null && capacity.runnerIds.includes(runnerId);
      if (pinned && (!merging || capacity.runnerIds.length === 1))
        return [{ ...entry, runnerIds: [runnerId] }];
      return merging && capacity.runnerIds.length
        ? [{ ...entry, runnerIds: capacity.runnerIds }]
        : [];
    },
  );
}

function holdsSession(item: Item): boolean {
  return holdsExecution(item) || item.state === "awaiting_input" || item.state === "paused";
}

function footprint(item: Item, options: SchedulerOptions): Admission {
  const repository =
    item.owner && item.repo
      ? `${item.owner}/${item.repo}`
      : options.defaultRepository
        ? `${options.defaultRepository.owner}/${options.defaultRepository.repo}`
        : "unbound";
  return {
    itemId: item.id,
    repositoryKey: repository.toLowerCase(),
    sessionId: item.sessionId,
  };
}

function fairOrder(
  candidates: readonly Item[],
  running: ReadonlyMap<string, number>,
  cap: number | null,
): { item: Item; capped: boolean }[] {
  const lines = new Map<string, Item[]>();
  for (const item of candidates) lines.set(item.turn, [...(lines.get(item.turn) ?? []), item]);
  const rank = new Map(candidates.map((item, index) => [item.id, index]));
  const load = new Map(running);
  const order: { item: Item; capped: boolean }[] = [];
  while (lines.size) {
    const head = (turn: string) => rank.get(lines.get(turn)![0]!.id)!;
    // Merge-queue work leads its owner's line and goes before any owner's other work.
    const merging = (turn: string) => lines.get(turn)![0]!.mergeAt !== null;
    const ahead = (turn: string, best: string) => {
      if (merging(turn) !== merging(best)) return merging(turn);
      const difference = (load.get(turn) ?? 0) - (load.get(best) ?? 0);
      return difference < 0 || (difference === 0 && head(turn) < head(best));
    };
    const next = [...lines.keys()].reduce((best, turn) => (ahead(turn, best) ? turn : best));
    const line = lines.get(next)!;
    const item = line.shift()!;
    if (!line.length) lines.delete(next);
    const count = load.get(next) ?? 0;
    order.push({ item, capped: cap !== null && count >= cap });
    load.set(next, count + 1);
  }
  return order;
}

function* depths(q: Q, items: Item[]): Steps<Map<string, number>> {
  const ids = new Map<string, string>();
  for (const item of items) {
    if (isTerminalWorkItemState(item.state) && ids.has(item.issueId)) continue;
    ids.set(item.issueId, item.id);
  }
  const edges = yield* listTaskBlocksSteps(q);
  const children = new Map<string, string[]>();
  for (const edge of edges) {
    const parent = ids.get(edge.blocker),
      child = ids.get(edge.blocked);
    if (parent && child) children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const result = new Map<string, number>();
  const visit = (id: string, seen: Set<string>): number => {
    if (seen.has(id)) return 0;
    const saved = result.get(id);
    if (saved !== undefined) return saved;
    const next = new Set(seen).add(id);
    const depth = 1 + Math.max(0, ...(children.get(id) ?? []).map((child) => visit(child, next)));
    result.set(id, depth);
    return depth;
  };
  for (const item of items) visit(item.id, new Set());
  return result;
}

function* yieldIdleMergeSessions(
  q: Q,
  items: readonly Item[],
  ready: ReadonlySet<string>,
  admission: ItemAdmission,
  now: number,
  inputs?: ReadinessInputs,
): Steps<void> {
  for (const item of items) {
    if (
      item.state !== "merge_queue" ||
      item.absent ||
      !(yield* admission.steps.canDispatchDelegation(q, item.delegationId, inputs)) ||
      !items.some(
        (other) =>
          other.id !== item.id && other.delegationId === item.delegationId && ready.has(other.id),
      )
    )
      continue;
    yield* releaseIdleSessionItemSteps(q, item.id, now);
  }
}

function* reportDependencyCycles(
  q: Q,
  items: readonly Item[],
  admission: ItemAdmission,
  sessionFor: (q: Q, itemId: string) => Steps<string | null>,
  now: number,
  inputs?: ReadinessInputs,
): Steps<void> {
  const delegations = new Map<string, Item[]>();
  for (const item of items)
    if (!item.absent)
      delegations.set(item.delegationId, [...(delegations.get(item.delegationId) ?? []), item]);
  for (const [delegationId, members] of delegations) {
    const issueIds = members.map((member) => member.issueId);
    const blocks = inputs?.blocks;
    if (
      !(blocks && issueIds.every((id) => blocks.has(id))
        ? issueIds.some((id) => blocks.get(id)!.length)
        : (yield* listBlocksOfSteps(q, issueIds)).length)
    )
      continue;
    const workspaceId = members.find((member) => member.workspaceId)?.workspaceId;
    if (!workspaceId || !(yield* admission.steps.canDispatchDelegation(q, delegationId, inputs)))
      continue;
    const held: Item[] = [];
    try {
      for (const member of members.sort((left, right) => left.position - right.position))
        if (
          (yield* readyItemsSteps(q, { itemId: member.id, workspaceId, inputs })).cycleHeldItemIds
            .length
        )
          held.push(member);
    } catch (caughtError2) {
      journalCaught(caughtError2, "scheduler.reportDependencyCycles.filter", null);
      continue;
    }
    if (!held.length) continue;
    let session: string | null = null;
    for (const member of held) {
      session = yield* sessionFor(q, member.id);
      if (session !== null) break;
    }
    if (!session) continue;
    const digest = createHash("sha256")
      .update(JSON.stringify(held.map((member) => member.id).sort()))
      .digest("hex");
    yield* enqueueOutboxOnceSteps(q, {
      target: "linear",
      op: "activity",
      orderingKey: session,
      idempotencyKey: `dependency-cycle:${delegationId}:${digest}`,
      payload: {
        sessionId: session,
        kind: "thought",
        body: `Linear dependencies contain a cycle. Update the dependencies in Linear to release this work: ${held.map((member) => member.identifier).join(", ")}. Unaffected work can continue.`,
      },
      now,
    });
  }
}

type PassQueue = {
  tail: Promise<unknown>;
  next: { options: SchedulerOptions; result: Promise<string[]> } | null;
};

const passes = new WeakMap<Db, PassQueue>();

const placementRaces = new WeakMap<Db, Map<string, { runnerId: string; count: number }>>();

export function recordPlacementRace(db: Db, itemId: string, runnerId: string, reason: string) {
  const races = placementRaces.get(db) ?? new Map();
  placementRaces.set(db, races);
  const previous = races.get(itemId);
  const count = previous?.runnerId === runnerId ? Math.min(previous.count + 1, 3) : 1;
  races.set(itemId, { runnerId, count });
  if (count === 3 && previous?.count !== 3)
    journal(`item ${itemId} placement race loop on runner ${runnerId}: ${reason}`);
}

export function clearPlacementRace(db: Db, itemId: string) {
  placementRaces.get(db)?.delete(itemId);
}

export function dispatch(db: Db, options: SchedulerOptions = {}): Promise<string[]> {
  let queue = passes.get(db);
  if (!queue) {
    queue = { tail: Promise.resolve(), next: null };
    passes.set(db, queue);
  }
  if (queue.next) {
    queue.next.options = options;
    return queue.next.result;
  }
  const pending = queue;
  const next = { options, result: Promise.resolve<string[]>([]) };
  next.result = pending.tail.then(() => {
    pending.next = null;
    return admit(db, next.options.admission ?? createAdmission({ db }), next.options);
  });
  pending.next = next;
  pending.tail = next.result.catch(() => undefined);
  return next.result;
}

async function admit(
  store: Db,
  admission: ItemAdmission,
  options: SchedulerOptions,
): Promise<string[]> {
  const now = options.now ?? Date.now();
  const races = placementRaces.get(store);
  const skipped = new Set<string>();
  const result = await store.transaction(function* (q) {
    yield* lockSchedulerAdmissionSteps(q);
    let armed = (yield* closeExpiredRunnerLeasesSteps(q, now)).armed;
    armed = (yield* requeueOrphanedWorkSteps(q, now)).armed || armed;
    armed = (yield* requeueUnplacedRunsSteps(q, now)).armed || armed;
    yield* releaseStrandedQueuedRunsSteps(q, now);
    const items = yield* schedulerItemsSteps(q, now);
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const [itemId, race] of races ?? []) {
      const item = byId.get(itemId);
      if (!item || item.cancelRequested || item.absent) races?.delete(itemId);
      else if (race.count === 3 && !item.placing) skipped.add(itemId);
    }
    const inputs = admission.steps.readiness
      ? yield* admission.steps.readiness(
          q,
          items.filter((item) => !item.absent).map((item) => item.id),
        )
      : undefined;
    const starts: { item: Item; start: StartAdmission; pause?: string }[] = [];
    const policyHolds = new Map<string, string>();
    const outages = new Map(
      (yield* listPolicyOutagesSteps(q)).map((row) => [row.repository.toLowerCase(), row]),
    );
    // A runner-setup hold waits for the delegator, not for a slot: it is neither started nor
    // counted as waiting, so no queue notice or start timeout reaches it. Only the
    // `runner_setup.check` job ends it, after a runner write, never this tick.
    for (const item of items)
      if (item.state === "queued" && !item.cancelRequested && !item.absent && !item.setupHeld) {
        const provisional =
          item.owner === null ? options.admissionRepository?.(item.id, item.version) : undefined;
        const outage = outages.get(
          `${item.owner ?? provisional?.owner}/${item.repo ?? provisional?.repo}`.toLowerCase(),
        );
        if (outage) {
          const label =
            outage.path === ".agents/closeout.yaml" ? "Closeout policy" : `\`${outage.path}\``;
          policyHolds.set(
            item.id,
            outage.error.startsWith("GitHub has not answered for 30 min (")
              ? `item ${item.identifier ?? item.id} held: ${outage.repository}'s ${label} read is waiting for GitHub (${outage.error}).`
              : `item ${item.identifier ?? item.id} held: ${outage.repository} has no usable ${label} on main (${outage.error}); Paws starts it once main has one`,
          );
        } else starts.push({ item, start: yield* admission.steps.canStart(q, item.id, inputs) });
      }
    const pauses = new Map((yield* listStartupPausesSteps(q)).map((p) => [p.repository, p]));
    for (const entry of starts) {
      const pause = pauses.get(`${entry.item.owner}/${entry.item.repo}`.toLowerCase());
      if (!pause?.line || !entry.start.ok || pause.probeItemId === entry.item.id) continue;
      const probing = startupProbeLive(pause.probeItemId ? byId.get(pause.probeItemId) : null);
      if (!probing && now >= pause.probeAt) continue;
      entry.start = { ok: false, held: "paused" };
      entry.pause = pause.line;
    }
    const paused = new Set(starts.filter(({ pause }) => pause).map(({ item }) => item.id));
    const policyRetries = new Map(
      (yield* pendingPolicyReadJobsSteps(q)).map((row) => [row.itemId, row]),
    );
    const ready = new Set(starts.filter(({ start }) => start.ok).map(({ item }) => item.id));
    for (const id of ready) if ((policyRetries.get(id)?.runAt ?? now) > now) ready.delete(id);
    yield* yieldIdleMergeSessions(q, items, ready, admission, now, inputs);
    if (options.sessionFor)
      yield* reportDependencyCycles(q, items, admission, options.sessionFor, now, inputs);
    const saved = yield* listSchedulerAdmissionsSteps(q);
    const held: Admission[] = [];
    const releasable: typeof saved = [];
    for (const row of saved) {
      const item = byId.get(row.itemId);
      if (
        (item && holdsSession(item)) ||
        (row.status === "running" && (row.lockedUntil === null || row.lockedUntil > now))
      ) {
        held.push(row);
        continue;
      }
      if (
        item?.state === "queued" &&
        ready.has(item.id) &&
        ["pending", "running"].includes(row.status)
      ) {
        const current = footprint(item, options);
        if (current.repositoryKey === row.repositoryKey || row.capacityWait !== null) {
          held.push(current);
          if (options.issueVm) releasable.push(row);
          continue;
        }
      }
      if (!paused.has(row.itemId)) yield* cancelAdmittedJobSteps(q, row.jobId, now);
      yield* dropSchedulerAdmissionSteps(q, row.itemId);
    }
    for (const item of items)
      if (
        item.state !== "queued" &&
        holdsSession(item) &&
        !held.some((entry) => entry.itemId === item.id)
      ) {
        const entry = footprint(item, options);
        const jobId = yield* latestItemJobIdSteps(
          q,
          item.id,
          [JOB_KIND.start, JOB_KIND.resume, JOB_KIND.reverify],
          ["pending", "running"],
        );
        if (jobId !== null)
          yield* saveSchedulerAdmissionSteps(q, {
            itemId: item.id,
            jobId,
            repositoryKey: entry.repositoryKey,
            sessionId: entry.sessionId,
            now,
          });
        held.push(entry);
      }
    const depth = yield* depths(q, items);
    // Merge-queue work goes first, in merge order: finished pull requests never wait behind new
    // implementation work.
    const rank = (a: Item, b: Item) =>
      Number(a.mergeAt === null) - Number(b.mergeAt === null) ||
      (a.mergePosition ?? Number.MAX_SAFE_INTEGER) - (b.mergePosition ?? Number.MAX_SAFE_INTEGER) ||
      (a.mergeAt ?? 0) - (b.mergeAt ?? 0) ||
      Number(!a.currentRunId) - Number(!b.currentRunId) ||
      (depth.get(b.id) ?? 0) - (depth.get(a.id) ?? 0) ||
      (a.priority || 5) - (b.priority || 5) ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id);
    const candidates = items
      .filter((item) => ready.has(item.id) && !skipped.has(item.id))
      .sort(rank);
    const slots = yield* taskSlots(q, now);
    const initialOpen = new Map(slots?.open);
    const credits = new Map<string, Map<string, number>>();
    const credit = (itemId: string, runnerId: string) => {
      const runId = byId.get(itemId)?.currentRunId;
      if (!slots || !runId) return 0;
      let excluding = credits.get(runId);
      if (!excluding) {
        excluding = slots.openExcluding(runId);
        credits.set(runId, excluding);
      }
      return Math.min(
        1,
        Math.max(0, (excluding.get(runnerId) ?? 0) - (initialOpen.get(runnerId) ?? 0)),
      );
    };
    const answers = new Map<string, ItemRunnerVerdictsOutcome | null>();
    let vmOwners: { itemId: string; runnerId: string }[] | null = null;
    let draining: Set<string> | null = null;
    function* outcomeFor(itemId: string): Steps<ItemRunnerVerdictsOutcome | null> {
      if (!options.itemRunners) return null;
      if (!answers.has(itemId)) answers.set(itemId, yield* options.itemRunners(q, itemId));
      return answers.get(itemId)!;
    }
    function* verdictsFor(itemId: string): Steps<ItemRunnerVerdicts | null> {
      return runnerVerdictsOnly(yield* outcomeFor(itemId));
    }
    type RunnerAvailability =
      | { kind: "unconstrained" }
      | { kind: "runner"; runnerId: string }
      | { kind: "pinned_busy"; runnerId: string }
      | { kind: "full" }
      | { kind: "no_runner" }
      | { kind: "blocked" };
    function* runnerAvailability(itemId: string): Steps<RunnerAvailability> {
      if (!options.itemRunners) return { kind: "unconstrained" };
      const verdicts = yield* verdictsFor(itemId);
      if (!verdicts) return { kind: "no_runner" };
      if (verdicts.awaitingModelAnswer) return { kind: "blocked" };
      const open = (id: string) =>
        (slots?.open.get(id) ?? 0) +
        credit(itemId, id) -
        (verdicts.pinnedRunnerId ? 0 : (pinnedQueue.get(id) ?? 0));
      let anyEligible = false;
      for (const runner of verdicts.runners) {
        if (runner.rejection !== null) {
          anyEligible ||= runner.code === "no_free_capacity";
          continue;
        }
        anyEligible = true;
        if (open(runner.id) - (yield* fixSlotsKept(itemId, runner.id)) > 0)
          return { kind: "runner", runnerId: runner.id };
      }
      if (verdicts.pinnedRunnerId) {
        const pinnedEligible = verdicts.runners.some(
          (runner) => runner.id === verdicts.pinnedRunnerId && runner.rejection === null,
        );
        return pinnedEligible
          ? { kind: "pinned_busy", runnerId: verdicts.pinnedRunnerId }
          : { kind: "blocked" };
      }
      if (anyEligible) return { kind: "full" };
      vmOwners ??= yield* issueVmRunnersSteps(q);
      draining ??= yield* drainingRunnerIdsSteps(q);
      const foreign = new Set([
        ...draining,
        ...vmOwners.filter((vm) => vm.itemId !== itemId).map((vm) => vm.runnerId),
      ]);
      const usable = verdicts.runners.filter((runner) => !foreign.has(runner.id));
      return usable.length === 0 && !verdicts.waitingForMoreMemory
        ? { kind: "no_runner" }
        : { kind: "blocked" };
    }
    function* openRunner(itemId: string): Steps<string | null | undefined> {
      const available = yield* runnerAvailability(itemId);
      if (available.kind === "unconstrained") return undefined;
      return available.kind === "runner" ? available.runnerId : null;
    }
    function* fixSlotsKept(itemId: string, runnerId: string): Steps<number> {
      const kept = slots?.fix.get(runnerId) ?? 0;
      if (!kept || byId.get(itemId)?.mergeAt !== null) return 0;
      for (const pin of pins)
        if (
          byId.get(pin.itemId)!.mergeAt !== null &&
          !reservedSlots.has(pin.jobId) &&
          pin.runnerIds.includes(runnerId)
        )
          return kept;
      for (const item of candidates) {
        if (item.mergeAt === null || held.some((entry) => entry.itemId === item.id)) continue;
        const verdicts = yield* verdictsFor(item.id);
        if (verdicts?.runners.some((runner) => runner.id === runnerId && runner.rejection === null))
          return kept;
      }
      return 0;
    }
    const choices = new Map<string, string>();
    const pinnedQueue = new Map<string, number>();
    const releasedSlots = new Map<string, string>();
    function* takeSlot(itemId: string): Steps<boolean> {
      if (releasedSlots.has(itemId)) {
        choices.set(itemId, releasedSlots.get(itemId)!);
        return true;
      }
      const runnerId = yield* openRunner(itemId);
      if (runnerId === undefined) return true;
      if (runnerId === null) return false;
      slots!.open.set(runnerId, slots!.open.get(runnerId)! - 1 + credit(itemId, runnerId));
      choices.set(itemId, runnerId);
      return true;
    }
    const pinTier = (pin: PinnedWait) =>
      pin.closeoutSince !== undefined ? 1 : byId.get(pin.itemId)!.mergeAt !== null ? 0 : 2;
    const pins = slots
      ? (yield* pinnedWaits(q, now))
          .filter(
            (pin) =>
              byId.has(pin.itemId) &&
              !byId.get(pin.itemId)!.planning &&
              !skipped.has(pin.itemId) &&
              pin.runnerIds.some((id) => slots.open.has(id)),
          )
          .sort(
            (a, b) =>
              pinTier(a) - pinTier(b) ||
              (a.closeoutSince ?? 0) - (b.closeoutSince ?? 0) ||
              (a.closeoutSince === undefined
                ? rank(byId.get(a.itemId)!, byId.get(b.itemId)!)
                : a.jobId - b.jobId),
          )
      : [];
    let pinned = 0;
    const reservedSlots = new Map<number, PinnedSlot>();
    // Pinned waits ranked ahead of `before` take their runner's next free slot, and are woken
    // when that slot is free now. On a full runner the wait holds the slot that frees next. The
    // reservation is saved on the wait's job, so runner placement keeps queued work off it. An
    // unpinned merge-queue wait takes a free slot on any of its runners; while all are full it
    // holds nothing, and the next tick gives it the first slot that frees.
    function* claimPinned(before?: Item): Steps<void> {
      for (; pinned < pins.length; pinned += 1) {
        const pin = pins[pinned]!;
        if (before && pin.closeoutSince === undefined && rank(byId.get(pin.itemId)!, before) > 0)
          return;
        let runnerId: string | undefined;
        for (const id of pin.runnerIds) {
          const open = (slots!.open.get(id) ?? 0) > 0;
          const limit = pin.accountLimits?.find((entry) => entry.runnerId === id);
          if (
            limit
              ? !open || !(yield* accountLimitClearedSteps(q, limit, now, options.accountChecks))
              : !open && pin.runnerIds.length > 1
          )
            continue;
          runnerId = id;
          break;
        }
        if (runnerId === undefined) continue;
        const open = slots!.open.get(runnerId) ?? 0;
        slots!.open.set(runnerId, open - 1);
        // Queued work ranked ahead already took every free slot; this wait waits its turn.
        if (open > 0 && free <= 0) continue;
        reservedSlots.set(pin.jobId, { runnerId, order: pinned });
        if (open <= 0) continue;
        yield* runPendingJobNowSteps(q, pin.jobId, now);
        free -= 1;
      }
    }
    for (const row of releasable) {
      const outcome = yield* outcomeFor(row.itemId);
      const verdicts = runnerVerdictsOnly(outcome);
      const intake = runnerVerdictsMissing(outcome)?.missing === "vm_intake";
      if (verdicts ? verdicts.issueVmsOff : !intake) continue;
      if ((yield* runnerAvailability(row.itemId)).kind !== "no_runner") continue;
      if (hasLiveIssueVm(yield* latestItemIssueVmSteps(q, row.itemId))) continue;
      if (!(yield* releaseParkedJobSteps(q, row.jobId, now, row.queue === JOB_KIND.start)))
        continue;
      held.splice(
        held.findIndex((entry) => entry.itemId === row.itemId),
        1,
      );
      yield* dropSchedulerAdmissionSteps(q, row.itemId);
    }
    const reserved = items.filter(
      (item) =>
        !item.placed &&
        !item.planning &&
        !skipped.has(item.id) &&
        (item.placing ||
          (item.state === "queued" && held.some((entry) => entry.itemId === item.id))),
    ).length;
    let free = slots === null ? Infinity : slots.total - slots.busy - reserved;
    const assignedRunners = new Map(
      (yield* schedulerRunnerSlotsSteps(q, now)).map((row) => [row.itemId, row.runnerId]),
    );
    for (const item of items)
      if (
        !item.placed &&
        !item.planning &&
        !skipped.has(item.id) &&
        (item.placing ||
          (item.state === "queued" && held.some((entry) => entry.itemId === item.id)))
      ) {
        const assigned = assignedRunners.get(item.id);
        if (assigned && slots) slots.open.set(assigned, (slots.open.get(assigned) ?? 0) - 1);
        else yield* takeSlot(item.id);
      }
    const running = new Map<string, number>();
    for (const item of items)
      if (
        holdsExecution(item) ||
        (item.state === "queued" && held.some((entry) => entry.itemId === item.id))
      )
        running.set(item.turn, (running.get(item.turn) ?? 0) + 1);
    const moves: string[] = [];
    const tentative = new Map<
      string,
      {
        previous: RunnerSlotMove | null;
        from: string;
        minutes: number;
        stored: StoredSessionMove | null;
      }
    >();
    const pinnedHolds = slots && options.itemRunners ? yield* pinnedHoldsSteps(q) : null;
    for (const item of candidates) {
      const hold = pinnedHolds?.get(item.id);
      const runId = item.currentRunId;
      if (!hold?.runnerId || hold.since === null) continue;
      const early = now - hold.since < SESSION_GRACE_MS;
      if (early && !options.storedSessionMove) continue;
      if (!runId || item.state !== "queued" || held.some((entry) => entry.itemId === item.id))
        continue;
      const verdicts = yield* verdictsFor(item.id);
      if (verdicts?.pinnedRunnerId !== hold.runnerId || (yield* openRunner(item.id)) !== null)
        continue;
      const previous = yield* runnerSlotMoveSteps(q, item.id);
      const recent = previous !== null && now - previous.movedAt < SLOT_MOVE_EVERY_MS;
      if (recent && !options.storedSessionMove) continue;
      const move = { runId, fromRunnerId: hold.runnerId, movedAt: now };
      yield* saveRunnerSlotMoveSteps(q, item.id, move);
      answers.delete(item.id);
      const to = yield* openRunner(item.id);
      const target = to ? (yield* verdictsFor(item.id))?.runners.find((r) => r.id === to) : null;
      const stored =
        (early || recent) && target
          ? {
              itemId: item.id,
              runId,
              agent: verdicts.agent,
              model: verdicts.model ?? null,
              runnerId: target.id,
            }
          : null;
      if (!target || (stored && !(yield* options.storedSessionMove!(q, { ...stored, now })))) {
        yield* saveRunnerSlotMoveSteps(q, item.id, previous);
        answers.set(item.id, verdicts);
        continue;
      }
      const from = verdicts.runners.find((r) => r.id === hold.runnerId)?.name ?? hold.runnerId;
      const minutes = Math.floor((now - hold.since) / 60_000);
      tentative.set(item.id, { previous, from, minutes, stored });
    }
    const planningUsed = yield* runnerPlanningSessionsSteps(q, now);
    const planningWaits = new Map<string, string>();
    function* planningRunner(itemId: string): Steps<string | null | undefined> {
      if (!options.itemRunners) return undefined;
      const verdicts = yield* verdictsFor(itemId);
      const open = verdicts?.runners.filter((runner) => runner.rejection === null) ?? [];
      const runner = open.find((entry) => (planningUsed.get(entry.id) ?? 0) < PLANNING_PLACES);
      if (runner) return runner.id;
      const offline = verdicts?.runners.every((entry) =>
        ["offline", "not_yours"].includes(entry.code ?? ""),
      );
      const names = open.map((entry) => entry.name).join(", ");
      if (open.length) planningWaits.set(itemId, `Waiting for a free planning place on ${names}`);
      else if (offline !== false) planningWaits.set(itemId, PLANNING_OFFLINE);
      return null;
    }
    const cap = options.ownerCap ?? null;
    const ownerReadiness = new Map<string, boolean | "no-agent-account" | null>();
    if (options.ownerHasRunner)
      for (const item of candidates)
        ownerReadiness.set(item.id, yield* options.ownerHasRunner(q, item.id));
    const waiters: Item[] = [];
    for (const item of candidates) {
      if (held.some((entry) => entry.itemId === item.id)) continue;
      const readiness = ownerReadiness.get(item.id);
      if (readiness !== "no-agent-account" && (slots === null || readiness !== false))
        waiters.push(item);
    }
    const vms = new Map<string, IssueVmPlacement | null>();
    function* vmFor(itemId: string): Steps<IssueVmPlacement | null> {
      if (!options.issueVm) return null;
      if (!vms.has(itemId)) vms.set(itemId, yield* options.issueVm(q, itemId));
      return vms.get(itemId)!;
    }
    // An item whose latest VM is still live keeps it, so its session doesn't move. This reads the
    // VM directly and creates nothing: a new VM is only requested when no runner slot is open.
    function* liveVmFor(itemId: string): Steps<IssueVmPlacement | null> {
      if (!options.issueVm || vms.has(itemId)) return vms.get(itemId) ?? null;
      const latest = yield* latestItemIssueVmSteps(q, itemId);
      return hasLiveIssueVm(latest) ? yield* vmFor(itemId) : null;
    }
    function* canUseVm(itemId: string): Steps<boolean> {
      if (!options.issueVm) return false;
      if (vms.has(itemId)) return vms.get(itemId) !== null;
      const probe = yield* options.issueVm(q, itemId, { create: false });
      if (probe === null) vms.set(itemId, null);
      return probe !== null;
    }
    const overflows = new Map<string, string>();
    const overflowTried = new Set<string>();
    function* overflowLine(item: Item, availability: RunnerAvailability): Steps<string> {
      const runners = runnerVerdictsOnly(answers.get(item.id))?.runners ?? [];
      const runnerId =
        availability.kind === "runner"
          ? availability.runnerId
          : runners.find(
              (runner) => runner.rejection === null || runner.code === "no_free_capacity",
            )?.id;
      const fields = runnerId
        ? [
            `runner=${runners.find((runner) => runner.id === runnerId)?.name ?? runnerId}`,
            slots?.terms.get(runnerId) ?? "capacity=0 work=0 helpers=0 reservations=0",
            `pinned=${pinnedQueue.get(runnerId) ?? 0}`,
            `fixKept=${yield* fixSlotsKept(item.id, runnerId)}`,
            `open=${slots?.open.get(runnerId) ?? 0}`,
          ]
        : ["runner=none"];
      const name = item.identifier ?? item.id;
      return `scheduler overflow item=${name} ${fields.join(" ")} free=${free} availability=${availability.kind}`;
    }
    const released: { vmId: string; itemId: string }[] = [];
    function* releaseUnusedVm(item: Item): Steps<string | null> {
      if (releasedSlots.has(item.id)) return releasedSlots.get(item.id)!;
      if (item.state !== "queued" || item.planning || !slots || !options.itemRunners) return null;
      if (free <= 0 || overlaps.has(item.id) || ![...slots.open.values()].some((n) => n > 0))
        return null;
      if (held.some((entry) => byId.get(entry.itemId)?.issueId === item.issueId)) return null;
      const latest = yield* latestItemIssueVmSteps(q, item.id);
      if (!hasLiveIssueVm(latest) || !["creating", "awake"].includes(latest!.state)) return null;
      const before = { answer: answers.get(item.id), owners: vmOwners };
      let runnerId = "";
      try {
        yield* q.transaction(function* (savepoint) {
          if (!(yield* releaseIssueVmSteps(savepoint, { id: latest!.id, now }))) throw KEEP_VM;
          answers.delete(item.id);
          vmOwners = null;
          const available = yield* runnerAvailability(item.id);
          if (available.kind !== "runner" || free + credit(item.id, available.runnerId) <= 0)
            throw KEEP_VM;
          runnerId = available.runnerId;
        });
      } catch (error) {
        if (error !== KEEP_VM) throw error;
        if (before.answer === undefined) answers.delete(item.id);
        else answers.set(item.id, before.answer);
        vmOwners = before.owners;
        return null;
      }
      vms.delete(item.id);
      released.push({ vmId: latest!.id, itemId: item.id });
      slots.open.set(runnerId, slots.open.get(runnerId)! - 1 + credit(item.id, runnerId));
      releasedSlots.set(item.id, runnerId);
      return runnerId;
    }
    const admitted: string[] = [];
    const outcomes = new Map<string, string>();
    let memo = { key: "", reasons: new Map<string, string | null>() };
    function* waiterReason(waiter: Item): Steps<string | null> {
      if (admitted.includes(waiter.id)) return null;
      const outcome = outcomes.get(waiter.id);
      if (outcome) return outcome;
      const key = `${admitted.length}:${outcomes.size}:${[
        ...(slots?.open.values() ?? []),
      ]}:${[...pinnedQueue]}`;
      if (memo.key !== key) memo = { key, reasons: new Map() };
      if (memo.reasons.has(waiter.id)) return memo.reasons.get(waiter.id)!;
      const vm = yield* liveVmFor(waiter.id);
      const open = vm ? !("wait" in vm) : (yield* openRunner(waiter.id)) !== null;
      const pin = !open && !vm && (yield* verdictsFor(waiter.id))?.pinnedRunnerId;
      const reason = open ? null : pin ? "pin" : "slot";
      memo.reasons.set(waiter.id, reason);
      return reason;
    }
    const skips = new Map<string, string>();
    const overlapping =
      options.overlapHold === false || !options.conflictProne
        ? (_item: Item, _occupants: readonly Item[]) => syncSteps((): Overlap | null => null)
        : yield* overlapGate(
            q,
            now,
            waiters,
            new Set(held.map((entry) => entry.itemId)),
            options.conflictProne,
            options.parallelFiles,
            waiterReason,
            (item, waiter, reason) =>
              skips.set(
                `item=${item.identifier ?? item.id} waiter=${waiter.identifier ?? waiter.id}`,
                reason,
              ),
          );
    const occupants = items.filter(
      (item) =>
        holdsExecution(item) ||
        item.state === "merge_queue" ||
        (item.state === "queued" && held.some((entry) => entry.itemId === item.id)),
    );
    const overlaps = new Map<string, Overlap>();
    const unheld: Item[] = [];
    const deferred: Item[] = [];
    for (const item of candidates) {
      if (held.some((entry) => entry.itemId === item.id)) continue;
      const overlap = yield* overlapping(item, occupants);
      if (overlap) overlaps.set(item.id, overlap);
      if (!overlap || overlap.start) (overlap ? deferred : unheld).push(item);
    }
    skips.clear();
    const order = fairOrder([...unheld, ...deferred], running, cap);
    const setup = new Set<string>();
    for (const { item, capped } of order) {
      const readiness = ownerReadiness.get(item.id);
      if (item.planning && readiness !== "no-agent-account") continue;
      const verdict = readiness === true ? null : yield* verdictsFor(item.id);
      if (!capped && verdict?.issueVmsOff && verdict.noOwnRunner) continue;
      const reportRunner =
        verdict?.runnerHold ||
        (verdict?.issueVmsOff &&
          !verdict.runners.some((runner) => runner.hostConfig === "sign-in"));
      if (
        readiness === "no-agent-account" ||
        (slots !== null &&
          readiness === false &&
          (capped || (!reportRunner && !(yield* canUseVm(item.id)))))
      )
        setup.add(item.id);
    }
    const vmWaits = new Map<string, string>();
    const vmSlots = new Set<string>();
    function countVmSlot(itemId: string, vm: IssueVmPlacement | null) {
      if (!vm || !("runnerId" in vm) || vmSlots.has(itemId) || !slots?.open.has(vm.runnerId))
        return;
      slots.open.set(vm.runnerId, slots.open.get(vm.runnerId)! - 1);
      vmSlots.add(itemId);
    }
    for (const { item, capped } of order) {
      if (capped || setup.has(item.id) || (yield* verdictsFor(item.id))?.awaitingModelAnswer)
        continue;
      countVmSlot(item.id, yield* liveVmFor(item.id));
      const pin = (yield* verdictsFor(item.id))?.pinnedRunnerId;
      if (pin) pinnedQueue.set(pin, (pinnedQueue.get(pin) ?? 0) + 1);
    }
    for (const { item, capped } of order)
      if (capped || setup.has(item.id)) outcomes.set(item.id, capped ? "cap" : "setup");
    const retried = new Set<string>();
    const attempts = [...order];
    for (const attempt of attempts) {
      const { item, capped } = attempt;
      if (capped || setup.has(item.id) || (yield* verdictsFor(item.id))?.awaitingModelAnswer)
        continue;
      yield* claimPinned(item);
      const releasedTo = yield* releaseUnusedVm(item);
      // The owner's runners come first; a new issue VM is only for overflow or no runner at all,
      // never when the item is pinned to a busy runner or blocked by account/policy refusals.
      let vm = item.planning ? null : yield* liveVmFor(item.id);
      if (vm && "wait" in vm) {
        vmWaits.set(item.id, vm.wait);
        outcomes.set(item.id, "slot");
        continue;
      }
      const refused = vm && (yield* verdictsFor(item.id))?.runners;
      if (
        refused?.length &&
        refused.every((runner) => runner.rejection !== null && runner.code !== "no_free_capacity")
      ) {
        outcomes.set(item.id, "slot");
        continue;
      }
      const availability: RunnerAvailability | null =
        vm || item.planning
          ? null
          : releasedTo
            ? { kind: "runner", runnerId: releasedTo }
            : yield* runnerAvailability(item.id);
      const ownerRunner = item.planning
        ? yield* planningRunner(item.id)
        : availability?.kind === "runner"
          ? availability.runnerId
          : null;
      const canOverflowToVm =
        !vm &&
        availability !== null &&
        (availability.kind === "unconstrained" ||
          availability.kind === "no_runner" ||
          availability.kind === "full" ||
          (availability.kind === "runner" && free + credit(item.id, availability.runnerId) <= 0));
      if (!vm && !canOverflowToVm && ownerRunner === null) {
        outcomes.set(item.id, "slot");
        continue;
      }
      const next = footprint(item, options);
      if (held.some((entry) => byId.get(entry.itemId)?.issueId === item.issueId)) {
        outcomes.set(item.id, "issue");
        continue;
      }
      // Work admitted earlier in this tick runs too; check overlap before creating a new VM.
      const overlap = yield* overlapping(item, occupants);
      if (overlap) {
        if (overlap.start || !overlaps.get(item.id)?.start) overlaps.set(item.id, overlap);
        if (overlap.start && !retried.has(item.id)) attempts.push(attempt);
        retried.add(item.id);
        continue;
      }
      if (canOverflowToVm) {
        overflowTried.add(item.id);
        const journaledAt = overflowJournaled.get(store)?.get(item.id);
        if (journaledAt === undefined || journaledAt <= now - OVERFLOW_JOURNAL_MS)
          overflows.set(item.id, yield* overflowLine(item, availability));
        vm = yield* vmFor(item.id);
        countVmSlot(item.id, vm);
      }
      if (vm && "wait" in vm) {
        vmWaits.set(item.id, vm.wait);
        outcomes.set(item.id, "slot");
        continue;
      }
      const prepare = vm !== null && "prepare" in vm;
      const runnerId = vm && "runnerId" in vm ? vm.runnerId : prepare ? null : ownerRunner;
      const reused = runnerId && !vm ? credit(item.id, runnerId) : 0;
      if (!vm && !item.planning && free + reused <= 0) {
        outcomes.set(item.id, "slot");
        continue;
      }
      overlaps.delete(item.id);
      if (vm && "runnerId" in vm) choices.set(item.id, vm.runnerId);
      else if (item.planning && ownerRunner)
        planningUsed.set(ownerRunner, (planningUsed.get(ownerRunner) ?? 0) + 1);
      else if (!prepare && !(yield* takeSlot(item.id))) {
        outcomes.set(item.id, "slot");
        continue;
      }
      const pin = runnerVerdictsOnly(answers.get(item.id))?.pinnedRunnerId;
      if (pin) pinnedQueue.set(pin, pinnedQueue.get(pin)! - 1);
      yield* cancelPendingItemJobsSteps(q, JOB_KIND.start, item.id, now);
      const handoff = options.handoffForItem
        ? yield* options.handoffForItem(q, item.id)
        : undefined;
      let jobId =
        policyRetries.get(item.id)?.id ??
        (yield* latestItemJobIdSteps(q, item.id, [JOB_KIND.resume], ["pending"]));
      if (jobId === null) {
        jobId = yield* enqueueJobSteps(q, {
          queue: JOB_KIND.start,
          payload: { itemId: item.id, ...(handoff ? { handoff } : {}) },
          now,
        });
        armed = true;
      }
      yield* saveSchedulerAdmissionSteps(q, {
        itemId: item.id,
        jobId,
        repositoryKey: next.repositoryKey,
        sessionId: next.sessionId,
        now,
        ...(choices.has(item.id) ? { runnerId: choices.get(item.id)! } : {}),
      });
      held.push(next);
      occupants.push(item);
      admitted.push(item.id);
      if (!item.planning && (!vm || (runnerId && slots?.open.has(runnerId)))) free -= 1 - reused;
    }
    for (const [itemId, { previous, from, minutes, stored }] of tentative) {
      const to = choices.get(itemId);
      const target =
        to && runnerVerdictsOnly(answers.get(itemId))?.runners.find((r) => r.id === to)?.name;
      const item = byId.get(itemId)!;
      if (
        !admitted.includes(itemId) ||
        !target ||
        (stored &&
          to !== stored.runnerId &&
          !(yield* options.storedSessionMove!(q, { ...stored, runnerId: to!, now })))
      ) {
        yield* saveRunnerSlotMoveSteps(q, itemId, previous);
        answers.delete(itemId);
        continue;
      }
      moves.push(
        stored
          ? `moved ${item.identifier ?? itemId} from ${from}: its session is stored and ${target} is free`
          : `moved ${item.identifier ?? itemId} from ${from} to ${target} after ${minutes} minutes waiting for a slot`,
      );
      if (item.sessionId)
        yield* enqueueOutboxOnceSteps(q, {
          target: "linear",
          op: "activity",
          orderingKey: item.sessionId,
          idempotencyKey: `slot-move:${itemId}:${now}`,
          payload: {
            sessionId: item.sessionId,
            kind: "thought",
            body: stored
              ? `Moving this work from ${from} to ${target}: its session is stored and ${target} is free. The next turn continues the agent's session on ${target}.`
              : `Moving this work from ${from} to ${target}: it waited ${minutes} minutes for a free slot on ${from}. The next turn continues on ${target} from its last checkpoint.`,
          },
          now,
        });
    }
    yield* claimPinned();
    yield* savePinnedSlotsSteps(q, reservedSlots);
    const waiting = order.filter(
      ({ item }) =>
        !admitted.includes(item.id) &&
        !setup.has(item.id) &&
        !overlaps.has(item.id) &&
        !vmWaits.has(item.id),
    );
    const noOverflow = new Map<string, string>();
    for (const item of options.issueVm ? candidates : []) {
      if (admitted.includes(item.id) || overflowTried.has(item.id) || item.planning) continue;
      if (vmWaits.has(item.id) || overlaps.has(item.id) || vms.get(item.id)) continue;
      if (order.find((entry) => entry.item.id === item.id)?.capped) continue;
      const outcome = yield* outcomeFor(item.id);
      const verdicts = runnerVerdictsOnly(outcome);
      const availability = yield* runnerAvailability(item.id);
      if (availability.kind !== "no_runner" && availability.kind !== "blocked") continue;
      const isHeld = held.some((entry) => entry.itemId === item.id);
      if (isHeld && !releasable.some((row) => row.itemId === item.id)) continue;
      const reason = isHeld
        ? "held"
        : setup.has(item.id)
          ? "setup"
          : runnerVerdictsMissing(outcome)?.missing === "admission_pending"
            ? "admission_pending"
            : verdicts?.pinnedRunnerId
              ? "pinned"
              : `availability=${availability.kind}`;
      noOverflow.set(
        item.id,
        `scheduler no_overflow item=${item.identifier ?? item.id} reason=${reason}`,
      );
    }
    const runnerReminders = new Map<string, string>();
    const missingVerdicts = new Map<string, RunnerVerdictsMissing>();
    function* noRunnerLine(itemId: string): Steps<string | null> {
      const planning = planningWaits.get(itemId);
      if (planning) return planning;
      if ((yield* openRunner(itemId)) !== null) return null;
      const outcome = yield* outcomeFor(itemId);
      let verdicts = runnerVerdictsOnly(outcome);
      if (!verdicts) {
        const missing = runnerVerdictsMissing(outcome)!;
        missingVerdicts.set(itemId, missing);
        return runnerVerdictsMissingLine(missing);
      }
      if (verdicts.waitingForMoreMemory) return verdicts.waitingForMoreMemory;
      const hold = verdicts.runnerHold;
      if (hold?.reminderKey) runnerReminders.set(itemId, hold.reminderKey);
      if (hold) return hold.text;
      const ownVm = yield* latestItemIssueVmSteps(q, itemId);
      if (ownVm && hasLiveIssueVm(ownVm) && !["failed", "deleting"].includes(ownVm.state)) {
        const own = verdicts.runners.find((runner) => runner.id === ownVm.runnerId);
        if (ownVm.state !== "awake" || !own) return VM_STARTING;
        if (own.rejection === null)
          return "Its issue VM is online: waiting for its slot to free up.";
        if (own.rejection === modelsNotProbedReason(verdicts.agent))
          return "Its issue VM is online: checking the agent's models.";
        return `Its issue VM ${own.name} can't take it: ${own.rejection}`;
      }
      vmOwners ??= yield* issueVmRunnersSteps(q);
      const foreign = new Set(
        vmOwners.filter((vm) => vm.itemId !== itemId).map((vm) => vm.runnerId),
      );
      verdicts = {
        ...verdicts,
        runners: verdicts.runners.filter((runner) => !foreign.has(runner.id)),
      };
      if (!verdicts.runners.length)
        return `No runner can take ${verdicts.repository ?? "this item"}: no paired runners available to its owner`;
      const pin = verdicts.runners.find(
        (runner) => runner.id === verdicts.pinnedRunnerId && runner.rejection === null,
      );
      const capacity = pin && slots?.capacity.get(pin.id);
      if (pin && capacity)
        return `waiting for a free slot on ${pin.name}, where its session runs (${capacity - Math.max((slots!.open.get(pin.id) ?? 0) + credit(itemId, pin.id), 0)} of ${capacity} busy)`;
      const quota = quotaCooldownLine(verdicts);
      if (quota) return quota;
      return runnerRejectionsLine(
        verdicts.runners.map((runner) => `${runner.name}: ${runner.rejection ?? RUNNER_FULL}`),
        verdicts.repository ?? undefined,
      );
    }
    const line = [
      ...waiting.filter(({ capped }) => !capped),
      ...waiting.filter(({ capped }) => capped),
    ].map(({ item }) => item.id);
    const busy = slots ? { busy: slots.total - Math.max(free, 0), total: slots.total } : null;
    const waitingFor = new Map<string, QueueWaitingFor>();
    if (busy && options.itemRunners && options.waitingFor)
      for (const [index, itemId] of line.entries()) {
        if (waiting.find(({ item }) => item.id === itemId)?.capped) continue;
        const slotText = queueLine({
          position: index + 1,
          busySlots: busy.busy,
          totalSlots: busy.total,
        });
        waitingFor.set(
          itemId,
          options.waitingFor(
            yield* outcomeFor(itemId),
            (yield* openRunner(itemId)) !== null,
            slotText,
          ),
        );
      }
    const holds: ItemHold[] = [];
    for (const { item, start, pause } of starts)
      if (!start.ok && start.held !== "missing" && start.held !== "cancelled")
        holds.push({
          itemId: item.id,
          reason: start.held,
          blockers:
            start.held === "blocked"
              ? yield* blockingIssuesSteps(q, item.id, inputs)
              : pause
                ? [pause]
                : [],
        });
    const deadlocks: string[] = [];
    for (const { item, capped } of waiting) {
      const codes = new Set(
        capped
          ? []
          : (yield* verdictsFor(item.id))?.runners.map((runner) => runner.rejection && runner.code),
      );
      if (codes.size === 2 && codes.has("other") && codes.has("pinned_elsewhere"))
        deadlocks.push(item.identifier ?? item.id);
      const noRunner = capped ? null : yield* noRunnerLine(item.id);
      const pin = capped ? undefined : (yield* verdictsFor(item.id))?.placementPinnedRunnerId;
      holds.push({
        itemId: item.id,
        reason: capped ? "cap" : "slot",
        blockers: noRunner === null ? [] : [noRunner],
        ...(pin ? { pinnedRunnerId: pin } : {}),
      });
    }
    for (const [itemId, wait] of vmWaits) holds.push({ itemId, reason: "slot", blockers: [wait] });
    for (const row of saved) {
      if (row.capacityWait === null || byId.get(row.itemId)?.state !== "queued") continue;
      if (!held.some((entry) => entry.itemId === row.itemId)) continue;
      const wait = runnerCapacityWait({ capacityWait: JSON.parse(row.capacityWait) });
      if (!wait) continue;
      const names: string[] = [];
      for (const id of wait.runnerIds) names.push((yield* runnerNameSteps(q, id)) ?? id);
      holds.push({
        itemId: row.itemId,
        reason: "slot",
        blockers: [
          names.length
            ? byId.get(row.itemId)!.planning
              ? `Waiting for a free planning place on ${names.join(", ")}`
              : `waiting for a free slot on ${names.join(", ")}`
            : ((yield* noRunnerLine(row.itemId)) ?? "No runner can take this item"),
        ],
      });
    }
    for (const wait of yield* usageLimitWaitsSteps(q)) {
      const at = holds.findIndex((hold) => hold.itemId === wait.itemId);
      if (overlaps.has(wait.itemId) || (at >= 0 && holds[at]!.reason !== "slot")) continue;
      if (at >= 0) holds.splice(at, 1);
      holds.push({
        itemId: wait.itemId,
        reason: "slot",
        blockers: [usageLimitLine(wait.agent, wait.until)],
      });
    }
    holds.push(
      ...[...overlaps].map(([itemId, overlap]): ItemHold => ({
        itemId,
        reason: "overlap",
        blockers: [overlap.blocker.identifier ?? overlap.blocker.id],
        overlapBlockerId: overlap.blocker.id,
        files: overlap.files,
        ...(overlap.start ? { start: overlap.start } : {}),
      })),
    );
    const verdicts: ItemRunnerVerdicts[] = [];
    for (const item of items)
      if (item.state === "queued" && !item.cancelRequested && !item.absent) {
        const found = yield* verdictsFor(item.id);
        if (found) verdicts.push(found);
      }
    yield* saveQueuePositionsSteps(
      q,
      line,
      busy,
      now,
      new Map(waiting.flatMap(({ item, capped }) => (capped && cap ? [[item.id, cap]] : []))),
      waitingFor,
    );
    const changes: string[] = [];
    for (const change of yield* saveItemHoldsSteps(q, holds, now)) {
      const name =
        byId.get(change.itemId)?.identifier ??
        (yield* itemLinearIdentifierSteps(q, change.itemId)) ??
        change.itemId;
      if (change.held?.reason === "blocked" && !change.held.blockers.length)
        journal(`scheduler inconsistency: item ${name} is held as blocked but has no open blocker`);
      changes.push(
        change.held ? `item ${name} held: ${holdLine(change.held)}` : `item ${name} no longer held`,
      );
    }
    const placements = new Map<string, { verdict: RunnerVerdictsMissing; itemVersion: number }>();
    for (const hold of holds) {
      const verdict = missingVerdicts.get(hold.itemId);
      if (
        hold.reason === "slot" &&
        verdict &&
        hold.blockers[0] === runnerVerdictsMissingLine(verdict)
      )
        placements.set(hold.itemId, { verdict, itemVersion: byId.get(hold.itemId)?.version ?? 0 });
    }
    yield* savePlacementObservationsSteps(q, placements, now);
    const waits = yield* itemWaitsSteps(
      q,
      items.map((item) => (admitted.includes(item.id) ? { ...item, liveJob: 1 } : item)),
      holds,
      new Map(
        line.flatMap((id, index) => (slots || runnerReminders.has(id) ? [[id, index + 1]] : [])),
      ),
    );
    for (const wait of waits)
      if (wait.kind === "runner") wait.reminderKey = runnerReminders.get(wait.itemId);
    yield* postWaitKeepalivesSteps(q, waits, now);
    yield* postConflictHoldsSteps(q, waits, now);
    return {
      armed,
      policyHolds,
      admitted,
      waits,
      waiting: waiting.map(({ item }) => item.id).filter((id) => !runnerReminders.has(id)),
      setup: [...setup],
      changes,
      moves,
      hostRefusals: hostRefusals(verdicts),
      skips,
      deadlocks,
      overflows,
      noOverflow,
      released,
    };
  });
  const journaled = skipJournaled.get(store) ?? new Map<string, number>();
  skipJournaled.set(store, journaled);
  for (const itemId of skipped) clearPlacementRace(store, itemId);
  for (const [pair, reason] of result.skips) {
    if ((journaled.get(pair) ?? -Infinity) > now - SKIP_JOURNAL_MS) continue;
    journaled.set(pair, now);
    journal(`overlap_waiter_skipped ${pair} waiter_reason=${reason}`);
  }
  for (const key of result.deadlocks) {
    if ((journaled.get(`deadlock:${key}`) ?? -Infinity) > now - SKIP_JOURNAL_MS) continue;
    journaled.set(`deadlock:${key}`, now);
    journal(`placement deadlock item=${key}`);
  }
  for (const [pair, at] of journaled) if (at <= now - SKIP_JOURNAL_MS) journaled.delete(pair);
  for (const line of result.moves) journal(line);
  for (const { vmId, itemId } of result.released)
    journal(`issue_vm_released vm=${vmId} item=${itemId} reason=owner_runner_free`);
  const overflowed = overflowJournaled.get(store) ?? new Map<string, number>();
  overflowJournaled.set(store, overflowed);
  for (const [itemId, at] of overflowed)
    if (at <= now - OVERFLOW_JOURNAL_MS) overflowed.delete(itemId);
  const skippedOverflow = noOverflowJournaled.get(store) ?? new Map<string, number>();
  noOverflowJournaled.set(store, skippedOverflow);
  for (const [itemId, at] of skippedOverflow)
    if (at <= now - NO_OVERFLOW_JOURNAL_MS) skippedOverflow.delete(itemId);
  for (const [itemId, line] of result.noOverflow) {
    if (skippedOverflow.has(itemId)) continue;
    skippedOverflow.set(itemId, now);
    journal(line);
  }
  for (const [itemId, line] of result.overflows) {
    if (overflowed.has(itemId)) continue;
    overflowed.set(itemId, now);
    journal(line);
  }
  if (result.armed) emitJobReady(store);
  if (options.log) for (const line of result.changes) options.log(line);
  const previous = loggedPolicyHolds.get(store);
  for (const [id, line] of result.policyHolds)
    if (previous?.get(id) !== line) (options.log ?? journal)(line);
  loggedPolicyHolds.set(store, result.policyHolds);
  await options.onWaiting?.(result.waiting);
  await options.onRunnerSetup?.(result.setup);
  await options.onWaits?.(result.waits);
  options.onRunnerHostRefusals?.(result.hostRefusals, now);
  return result.admitted;
}

export async function registerScheduler(
  jobs: JobLoop,
  tick: () => void | Promise<void>,
  now = Date.now(),
): Promise<void> {
  jobs.register(TICK, tick);
  await enqueueJobOnce(jobs.store, { queue: TICK, jobKey: TICK, recurringEveryMs: 30_000, now });
}
