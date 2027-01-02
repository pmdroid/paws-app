import { readableRows, storedRow } from "./stored-row";
import { issueVm } from "./schema-pg";
import { lockVmAllocationBudgetSteps, memberIssueVmWhere } from "./vm-allocations";
import { itemVisibleSql } from "./visible-items";
import { itemKeySql } from "./item-key";
import { itemStateSinceSql } from "./item-state-since";
import type { IssueVmProviderProgress, IssueVmSpec } from "./schema-pg/issue-vms";
import {
  and,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { createHash } from "node:crypto";
import { agentListText, readAgentList } from "../runner-protocol";
import {
  ISSUE_VM_STATES,
  TERMINAL_WORK_ITEM_STATES,
  ulid,
  type IssueVmState,
  type WorkItemState,
} from "../core";
import { type Q, type Steps } from "./db";
import { journal } from "./journal";

import { checkVmProviderState, type VmProviderState } from "./vm-provider";

export { ISSUE_VM_STATES, type IssueVmState };
export type IssueVmProvider = string;

/* Invariant: Every writer of a VM's state takes the states that it may leave from here. A move that isn't listed is refused, so a late answer never brings back a VM that is being deleted. */
export const ISSUE_VM_EDGES: Record<IssueVmState, readonly IssueVmState[]> = {
  creating: ["awake", "unknown", "failed", "deleting", "deleted"],
  awake: ["asleep", "unknown", "failed", "deleting", "deleted"],
  asleep: ["awake", "unknown", "failed", "deleting", "deleted"],
  unknown: ["awake", "asleep", "failed", "deleting"],
  deleting: ["deleted"],
  failed: ["deleting"],
  // Why: Only `deleteLateIssueVmSteps` does this, for a VM that its provider made after Paws deleted it.
  deleted: ["deleting"],
};

const ENDED_STATES: IssueVmState[] = ["deleted", "failed"];
const LIVE_STATES = ISSUE_VM_STATES.filter((state) => !ENDED_STATES.includes(state));
const statesBefore = (to: IssueVmState, among: readonly IssueVmState[] = LIVE_STATES) =>
  among.filter((from) => ISSUE_VM_EDGES[from].includes(to));
export const ISSUE_VM_KEEP_ITEM_STATES: readonly WorkItemState[] = [
  "running",
  "verifying",
  "recovering",
  "queued",
];
// Why: A quick answer then costs no sleep and wake.
export const ISSUE_VM_ANSWER_GRACE_MS = 5 * 60_000;
/* Invariant: After this many failed provider deletes, a VM stops blocking its item and its budget place. */
export const ISSUE_VM_DELETE_MAX_FAILURES = 3;

export type { IssueVmProviderProgress, IssueVmSpec, ProbeProfile } from "./schema-pg/issue-vms";

export type IssueVm = {
  id: string;
  workspaceId: string;
  /* Invariant: Null for a VM that belongs to an execution. */
  itemId: string | null;
  executionId: string | null;
  memberUserId: string;
  provider: IssueVmProvider;
  providerState?: VmProviderState | null;
  hostRunnerId: string | null;
  runnerId: string | null;
  state: IssueVmState;
  createdAt: number;
  stateAt: number;
  deletedAt: number | null;
  want: "awake" | "asleep";
  wantAt?: number | null;
  answersSince?: number | null;
  operation: IssueVmOperation | null;
  deadlineAt: number | null;
  generation: number;
  failure: string | null;
  deleteFailures: number;
  providerProgress?: IssueVmProviderProgress | null;
  releasedAt?: number | null;
  spec?: IssueVmSpec | null;
  agentsSha256?: string | null;
  provisionedSize?: { vcpus: number; memoryGb: number; diskGb: number } | null;
};

export type IssueVmOperation = "create" | "wake" | "sleep";

type NewIssueVmOwner =
  | { itemId: string; executionId?: undefined }
  | { executionId: string; itemId?: undefined };

export type NewIssueVm = NewIssueVmOwner & {
  providerState?: VmProviderState;
  id?: string;
  workspaceId: string;
  memberUserId: string;
  provider: IssueVmProvider;
  hostRunnerId?: string | null;
  spec?: IssueVmSpec | null;
  now: number;
};

/* Invariant: The runner installs in this order: the implementer's agent, the reviewer's, then the others. */
function* saveAgentListSteps(
  q: Q,
  { workspaceId, spec }: Pick<NewIssueVm, "workspaceId" | "spec">,
) {
  const programs = (q.workspaceAgents?.(workspaceId) ?? []).flatMap(({ program }) => program ?? []);
  if (!programs.length) return null;
  const order = [spec?.probeAgent, ...(spec?.probeProfiles ?? []).map(({ agent }) => agent)];
  const rank = ({ agent }: { agent: string }) =>
    order.includes(agent) ? order.indexOf(agent) : order.length;
  const list = agentListText(programs.toSorted((a, b) => rank(a) - rank(b)));
  const sha256 = createHash("sha256").update(list).digest("hex");
  yield* q.exec(q.orm.insert(q.t.agentList).values({ sha256, list }).onConflictDoNothing());
  return sha256;
}

/* Invariant: The exact text saved when making the VM started, and only while its runner is being set up. A VM that is ready never gets a list. */
export function* creatingIssueVmAgentListSteps(q: Q, runnerId: string) {
  const { issueVm: v, agentList: l } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ list: l.list })
      .from(v)
      .innerJoin(l, eq(l.sha256, v.agentsSha256))
      .where(and(eq(v.runnerId, runnerId), eq(v.state, "creating"))),
  );
  return row?.list;
}

export function* agentListSteps(q: Q, sha256: string) {
  const { agentList: l } = q.t;
  const row = yield* q.one(q.orm.select({ list: l.list }).from(l).where(eq(l.sha256, sha256)));
  return row ? readAgentList(row.list) : [];
}

export function* agentListsSteps(q: Q, sha256s: readonly string[]) {
  const { agentList: l } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ sha256: l.sha256, list: l.list })
      .from(l)
      .where(inArray(l.sha256, [...new Set(sha256s)])),
  );
  return new Map(rows.map(({ sha256, list }) => [sha256, readAgentList(list)]));
}

export function* insertIssueVmSteps(q: Q, input: NewIssueVm) {
  const { now, hostRunnerId, id = ulid(now), ...row } = input;
  checkVmProviderState(input.providerState);
  const agentsSha256 = yield* saveAgentListSteps(q, input);
  yield* q.exec(
    q.orm.insert(q.t.issueVm).values({
      ...row,
      agentsSha256,
      id,
      hostRunnerId: hostRunnerId ?? null,
      state: "creating",
      createdAt: now,
      stateAt: now,
      wantAt: now,
      answersSince: now,
    }),
  );
  return id;
}

export function* listIssueVmsSteps(
  q: Q,
  workspaceId: string,
  failedSince: number,
  sessionIds: readonly string[] | undefined,
  owner?: string,
) {
  const { issueVm: vm, workItem: item, workspaceUser: member, runner, execution } = q.t;
  const host = alias(runner, "host_runner");
  return yield* q.all(
    q.orm
      .select({
        id: vm.id,
        provider: vm.provider,
        providerVmId: vm.providerVmId,
        state: vm.state,
        stateSince: vm.stateAt,
        providerProgress: vm.providerProgress,
        generation: vm.generation,
        createdAt: vm.createdAt,
        operation: vm.operation,
        spec: vm.spec,
        failure: vm.failure,
        /* Invariant: Null for a VM that belongs to an execution. Its title is the step it works for. */
        identifier: sql<string | null>`${itemKeySql(item)}`,
        title: sql<string>`coalesce(${item.title}, ${execution.input}->>'step', ${execution.kind}, '')`,
        memberUserId: vm.memberUserId,
        memberName: member.name,
        hostRunnerName: host.name,
        runnerName: runner.name,
        runnerId: runner.id,
      })
      .from(vm)
      .leftJoin(item, eq(item.id, vm.itemId))
      .leftJoin(execution, eq(execution.id, vm.executionId))
      .innerJoin(member, eq(member.id, vm.memberUserId))
      .leftJoin(host, eq(host.id, vm.hostRunnerId))
      .leftJoin(runner, eq(runner.id, vm.runnerId))
      .where(
        and(
          eq(vm.workspaceId, workspaceId),
          owner === undefined ? undefined : memberIssueVmWhere(q, owner),
          ne(vm.state, "deleted"),
          or(
            ne(vm.state, "failed"),
            gte(vm.stateAt, failedSince),
            and(isNull(vm.deletedAt), isNotNull(vm.providerVmId)),
          ),
          sessionIds === undefined ? undefined : itemVisibleSql(item, sessionIds),
        ),
      )
      .orderBy(desc(vm.createdAt), desc(vm.id))
      .limit(100),
  );
}

export function* workspaceIssueVmProvidersSteps(q: Q, workspaceId: string) {
  const vm = q.t.issueVm;
  return (yield* q.all(
    q.orm
      .selectDistinct({ provider: vm.provider })
      .from(vm)
      .where(and(eq(vm.workspaceId, workspaceId), ne(vm.state, "deleted"))),
  )).map((r) => r.provider);
}
type IssueVmStored = Q["t"]["issueVm"]["$inferSelect"];

const vmOf = (row: IssueVmStored) =>
  storedRow(issueVm, row, row.id) as IssueVmStored & IssueVmPhaseRow;

export function* issueVmByIdSteps(q: Q, id: string) {
  const { issueVm: v } = q.t;
  const row = yield* q.one(q.orm.select().from(v).where(eq(v.id, id)));
  return row ? vmOf(row) : null;
}

/* Why: Called after a write that changed nothing. An older generation is an ordinary late answer, which its caller reports. */
function* reportRefusedMoveSteps(
  q: Q,
  input: { id: string; generation: number; to: IssueVmState; before: IssueVmState[] },
) {
  const vm = yield* issueVmByIdSteps(q, input.id);
  if (!vm || vm.generation !== input.generation || input.before.includes(vm.state)) return;
  journal(`issue_vm_move_refused vm=${vm.id} from=${vm.state} to=${input.to}`);
}

export function* updateLiveIssueVmStateSteps(
  q: Q,
  input: { id: string; generation: number; state: IssueVmState; now: number },
) {
  const { issueVm: v } = q.t;
  const before = statesBefore(input.state);
  const rows = yield* q.all(
    q.orm
      .update(v)
      .set({
        state: input.state,
        stateAt: input.now,
        ...(input.state === "deleted" ? { deletedAt: input.now } : {}),
      })
      .where(and(eq(v.id, input.id), eq(v.generation, input.generation), inArray(v.state, before)))
      .returning({ id: v.id }),
  );
  if (!rows.length) yield* reportRefusedMoveSteps(q, { ...input, to: input.state, before });
  return rows.length;
}

export function* lockIssueVmSteps(q: Q, id: string) {
  const { issueVm: v } = q.t;
  const row = yield* q.one(q.orm.select().from(v).where(eq(v.id, id)).for("update"));
  return row ? vmOf(row) : null;
}

export function* saveIssueVmProviderProgressSteps(
  q: Q,
  id: string,
  progress: IssueVmProviderProgress,
) {
  const vm = q.t.issueVm;
  yield* q.exec(
    q.orm
      .update(vm)
      .set({ providerProgress: progress })
      .where(and(eq(vm.id, id), eq(vm.generation, progress.generation))),
  );
}

export type IssueVmPhaseRow = IssueVm & {
  providerVmId: string | null;
  packagesAt: number | null;
  tokenMintedAt: number | null;
};

export function* latestItemIssueVmSteps(q: Q, itemId: string): Steps<IssueVmPhaseRow | null> {
  const { issueVm: v } = q.t;
  const row = yield* q.one(
    q.orm
      .select()
      .from(v)
      .where(and(eq(v.itemId, itemId), isNull(v.releasedAt)))
      .orderBy(desc(notInArray(v.state, ENDED_STATES)!), desc(v.createdAt), desc(v.id))
      .limit(1),
  );
  return row ? vmOf(row) : null;
}

/* Why: A failure can arrive after its VM was deleted, so this finds a VM in any state. */
export function* itemRunnerIssueVmSteps(q: Q, itemId: string, runnerId: string) {
  const { issueVm: v } = q.t;
  const row = yield* q.one(
    q.orm
      .select()
      .from(v)
      .where(and(eq(v.itemId, itemId), eq(v.runnerId, runnerId))),
  );
  return row ? vmOf(row) : null;
}

/* Invariant: The same VM of each item that `latestItemIssueVmSteps` gives. */
export function* latestItemIssueVmsSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<IssueVmPhaseRow[]> {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .selectDistinctOn([v.itemId])
      .from(v)
      .where(and(inArray(v.itemId, [...itemIds]), isNull(v.releasedAt)))
      .orderBy(v.itemId, desc(notInArray(v.state, ENDED_STATES)!), desc(v.createdAt), desc(v.id)),
  );
  return rows as IssueVmPhaseRow[];
}

export const DEDICATED_CHECK_RUNNER_REQUIRED = "Check plugins require this work's awake VM.";

/* Invariant: Check plugins inspect a mutable checkout that belongs to this item alone, so its own awake VM must hold it. */
export function* dedicatedCheckRunnerSteps(q: Q, itemId: string, runnerId: string) {
  const vm = yield* latestItemIssueVmSteps(q, itemId);
  if (!vm || vm.state !== "awake" || vm.runnerId !== runnerId || vm.releasedAt !== null)
    return false;
  const runner = q.t.runner;
  const row = yield* q.one(
    q.orm.select({ isolation: runner.isolation }).from(runner).where(eq(runner.id, runnerId)),
  );
  return row?.isolation === "issue_vm";
}

export function hasLiveIssueVm(latest: IssueVm | null): boolean {
  return (
    latest !== null &&
    latest.state !== "deleted" &&
    !(latest.state === "failed" && latest.deletedAt !== null)
  );
}

export function issueVmBuild({ vcpus, memoryGb, diskGb, packages }: IssueVmSpec): IssueVmSpec {
  return { vcpus, memoryGb, diskGb, packages };
}

export type IssueVmMove = Partial<
  Pick<
    IssueVm,
    | "state"
    | "operation"
    | "deadlineAt"
    | "failure"
    | "providerProgress"
    | "providerState"
    | "deleteFailures"
    | "releasedAt"
  >
>;

export function* moveIssueVmSteps(
  q: Q,
  input: { id: string; generation: number; set: IssueVmMove; now: number },
) {
  const { issueVm: v } = q.t;
  const { state, ...rest } = input.set;
  checkVmProviderState(rest.providerState);
  const before = state === undefined ? LIVE_STATES : statesBefore(state);
  const rows = yield* q.all(
    q.orm
      .update(v)
      .set({
        ...rest,
        ...(state === undefined ? {} : { state, stateAt: input.now }),
        ...(state === "deleted" ? { deletedAt: input.now } : {}),
        generation: input.generation + 1,
      })
      .where(and(eq(v.id, input.id), eq(v.generation, input.generation), inArray(v.state, before)))
      .returning({ id: v.id }),
  );
  if (!rows.length && state !== undefined)
    yield* reportRefusedMoveSteps(q, { ...input, to: state, before });
  return rows.length > 0;
}

const FINISHED_ITEM_STATES: readonly WorkItemState[] = [...TERMINAL_WORK_ITEM_STATES, "failed"];

export type IssueVmCreateClaim =
  | { outcome: "claimed" }
  | { outcome: "stale" }
  | { outcome: "retired"; reason: "released" | "item_ended" | "unwanted" };

export function* claimIssueVmCreateSteps(
  q: Q,
  input: { id: string; generation: number; deadlineAt: number; now: number },
): Steps<IssueVmCreateClaim> {
  const { issueVm: v, workItem: i } = q.t;
  const found = yield* q.one(
    q.orm
      .select({ vm: v, itemState: i.state })
      .from(v)
      .leftJoin(i, eq(i.id, v.itemId))
      .where(eq(v.id, input.id))
      .for("update", { of: [v] }),
  );
  const vm = found?.vm;
  if (
    vm === undefined ||
    vm.generation !== input.generation ||
    vm.state !== "creating" ||
    vm.operation !== null
  )
    return { outcome: "stale" };
  const reason =
    vm.releasedAt !== null
      ? ("released" as const)
      : found!.itemState !== null && FINISHED_ITEM_STATES.includes(found!.itemState)
        ? ("item_ended" as const)
        : vm.want === "asleep"
          ? ("unwanted" as const)
          : null;
  const untouched = vm.runnerId === null && vm.providerVmId === null;
  const where = and(eq(v.id, vm.id), eq(v.generation, vm.generation));
  if (reason !== null && untouched) {
    yield* q.exec(
      q.orm
        .update(v)
        .set({
          state: "deleted",
          stateAt: input.now,
          deletedAt: input.now,
          operation: null,
          deadlineAt: null,
          failure: null,
          generation: vm.generation + 1,
        })
        .where(and(where, inArray(v.state, statesBefore("deleted", ["creating"])))),
    );
    return { outcome: "retired", reason };
  }
  yield* q.exec(
    q.orm
      .update(v)
      .set({ operation: "create", deadlineAt: input.deadlineAt, generation: vm.generation + 1 })
      .where(where),
  );
  return { outcome: "claimed" };
}

/* Invariant: The agents that a live VM's item needs now. The rest of its spec stays as it was made. */
export function* setIssueVmProbesSteps(
  q: Q,
  { id, ...probes }: { id: string } & Required<Pick<IssueVmSpec, "probeAgent" | "probeProfiles">>,
) {
  const { issueVm: v } = q.t;
  const row = yield* q.one(q.orm.select({ spec: v.spec }).from(v).where(eq(v.id, id)));
  const spec = row?.spec && { ...row.spec, ...probes };
  if (!spec || Bun.deepEquals(spec, row.spec)) return;
  yield* q.exec(q.orm.update(v).set({ spec }).where(eq(v.id, id)));
}

export function* setIssueVmWantSteps(
  q: Q,
  input: { id: string; want: IssueVm["want"]; now: number },
) {
  const { issueVm: v } = q.t;
  yield* q.exec(
    q.orm
      .update(v)
      .set({ want: input.want, wantAt: input.now })
      .where(and(eq(v.id, input.id), ne(v.want, input.want))),
  );
}

export function* sweptIssueVmIdsSteps(q: Q) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: v.id })
      .from(v)
      .where(notInArray(v.state, [...ENDED_STATES, "deleting"]))
      .orderBy(v.id),
  );
  return rows.map((row) => row.id);
}

export function* liveHostIssueVmsSteps(q: Q, hostRunnerId: string) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        id: v.id,
        state: v.state,
        want: v.want,
        spec: v.spec,
        operation: v.operation,
        agentsSha256: v.agentsSha256,
      })
      .from(v)
      .where(and(eq(v.hostRunnerId, hostRunnerId), notInArray(v.state, ENDED_STATES)))
      .orderBy(v.id),
  );
  return rows.map((row) => ({
    id: row.id,
    spec: row.spec,
    agentsSha256: row.agentsSha256,
    state: storedRow(v, row, row.id, ["state"]).state,
    // Security: The host stops a unit it is told is asleep, so that waits for a claimed sleep, which waits for the guest's clean answer.
    want: (row.operation === "sleep" || (row.state === "asleep" && row.want === "asleep")
      ? "asleep"
      : "awake") as IssueVm["want"],
  }));
}

export function* reportHostIssueVmUnitsSteps(
  q: Q,
  input: {
    hostRunnerId: string;
    running: string[];
    packageFailures?: { id: string; reason: string }[];
    now: number;
  },
) {
  const { issueVm: v } = q.t;
  const live = and(eq(v.hostRunnerId, input.hostRunnerId), isNull(v.deletedAt));
  yield* q.exec(
    q.orm
      .update(v)
      .set({
        unitRunning: input.running.length === 0 ? false : inArray(v.id, input.running),
        unitSeenAt: input.now,
      })
      .where(live),
  );
  for (const { id, reason } of input.packageFailures ?? [])
    yield* q.exec(
      q.orm
        .update(v)
        .set({ failure: `Installing issue VM packages failed: ${reason}` })
        .where(and(live, eq(v.id, id), eq(v.state, "creating"))),
    );
}

export function* hostIssueVmsAwaitingEnrollmentSteps(q: Q, hostRunnerId: string) {
  const { issueVm: v, workspaceMember: m } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        id: v.id,
        workspaceId: v.workspaceId,
        memberUserId: v.memberUserId,
        spec: v.spec,
        active: m.active,
        revokedAt: m.revokedAt,
      })
      .from(v)
      .leftJoin(m, and(eq(m.workspaceId, v.workspaceId), eq(m.userId, v.memberUserId)))
      .where(
        and(
          eq(v.hostRunnerId, hostRunnerId),
          eq(v.state, "creating"),
          isNull(v.runnerId),
          isNull(v.deletedAt),
        ),
      )
      .orderBy(v.id),
  );
  return rows.map(({ active, revokedAt, ...row }) => ({
    ...row,
    memberUsable: active === 1 && revokedAt === null,
  }));
}

export function* markIssueVmTokenMintedSteps(q: Q, input: { id: string; now: number }) {
  const { issueVm: v } = q.t;
  yield* q.exec(q.orm.update(v).set({ tokenMintedAt: input.now }).where(eq(v.id, input.id)));
}

export type HostIssueVmUnit = {
  failure: string | null;
  state: IssueVmState;
  hostRunnerId: string | null;
  runnerId: string | null;
  deletedAt: number | null;
  unitRunning: boolean | null;
  unitSeenAt: number | null;
};

export function* hostIssueVmUnitSteps(q: Q, id: string) {
  const { issueVm: v } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        state: v.state,
        failure: v.failure,
        hostRunnerId: v.hostRunnerId,
        runnerId: v.runnerId,
        deletedAt: v.deletedAt,
        unitRunning: v.unitRunning,
        unitSeenAt: v.unitSeenAt,
      })
      .from(v)
      .where(eq(v.id, id)),
  );
  return (row ?? null) as HostIssueVmUnit | null;
}

/* Why: A released VM is no longer the item's, so it holds no budget place and its item may get a new one. */
export function* issueVmsInUseSteps(q: Q, input: { workspaceId: string; memberUserId?: string }) {
  const { issueVm: v, workItem: i } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ inUse: count() })
      .from(v)
      .leftJoin(i, eq(i.id, v.itemId))
      .where(
        and(
          eq(v.workspaceId, input.workspaceId),
          notInArray(v.state, ENDED_STATES),
          isNull(v.releasedAt),
          or(
            ne(v.state, "asleep"),
            isNull(i.state),
            notInArray(i.state, [...FINISHED_ITEM_STATES]),
          ),
          input.memberUserId === undefined ? undefined : memberIssueVmWhere(q, input.memberUserId),
        ),
      ),
  );
  return Number(row?.inUse ?? 0);
}

export type NewIssueVmGrant = {
  id?: string;
  workspaceId: string;
  memberUserId: string;
  limit: number;
  endsAt: number;
  grantedBy: string;
  now: number;
};

export function* insertIssueVmGrantSteps(q: Q, input: NewIssueVmGrant) {
  const { now, id = ulid(now), ...row } = input;
  yield* q.exec(q.orm.insert(q.t.issueVmGrant).values({ ...row, id, createdAt: now }));
  return id;
}

export type IssueVmGrant = {
  id: string;
  workspaceId: string;
  memberUserId: string;
  limit: number;
  endsAt: number;
  grantedBy: string;
  createdAt: number;
  revokedAt: number | null;
};

export function* activeIssueVmGrantsSteps(q: Q, input: { workspaceId: string; at: number }) {
  const { issueVmGrant: g } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(g)
      .where(
        and(
          eq(g.workspaceId, input.workspaceId),
          or(isNull(g.revokedAt), gt(g.revokedAt, input.at)),
          gt(g.endsAt, input.at),
        ),
      )
      .orderBy(desc(g.limit), desc(g.endsAt), desc(g.id)),
  );
  return rows;
}

export function* revokeIssueVmGrantSteps(
  q: Q,
  input: { workspaceId: string; id: string; now: number },
) {
  const { issueVmGrant: g } = q.t;
  const row = yield* q.one(
    q.orm
      .update(g)
      .set({ revokedAt: input.now })
      .where(and(eq(g.id, input.id), eq(g.workspaceId, input.workspaceId), isNull(g.revokedAt)))
      .returning(),
  );
  return row ?? null;
}

export function* issueVmStateCountsSteps(q: Q, workspaceId: string) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ memberUserId: v.memberUserId, state: v.state, vms: count() })
      .from(v)
      .where(
        and(
          eq(v.workspaceId, workspaceId),
          notInArray(v.state, ENDED_STATES),
          isNull(v.releasedAt),
        ),
      )
      .groupBy(v.memberUserId, v.state),
  );
  return rows.map((row) => ({
    ...storedRow(v, row, `of ${row.memberUserId}`, ["state"]),
    vms: Number(row.vms),
  }));
}

export function* activeIssueVmGrantLimitSteps(
  q: Q,
  input: { workspaceId: string; memberUserId: string; at: number },
) {
  const { issueVmGrant: g } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ limit: max(g.limit) })
      .from(g)
      .where(
        and(
          eq(g.workspaceId, input.workspaceId),
          eq(g.memberUserId, input.memberUserId),
          or(isNull(g.revokedAt), gt(g.revokedAt, input.at)),
          gt(g.endsAt, input.at),
        ),
      ),
  );
  return row?.limit ?? null;
}

export function* openIssueVmAwakeSteps(
  q: Q,
  { issueVmId, hourlyUsd, now }: { issueVmId: string; hourlyUsd: number | null; now: number },
) {
  const row = { id: ulid(now), issueVmId, startedAt: now, hourlyUsd };
  yield* q.exec(q.orm.insert(q.t.issueVmAwake).values(row).onConflictDoNothing());
}

export function* issueVmWasAwakeSteps(q: Q, issueVmId: string) {
  const { issueVmAwake: a } = q.t;
  const row = yield* q.one(
    q.orm.select({ id: a.id }).from(a).where(eq(a.issueVmId, issueVmId)).limit(1),
  );
  return row !== undefined && row !== null;
}

export function* closeIssueVmAwakeSteps(q: Q, input: { issueVmId: string; now: number }) {
  const { issueVmAwake: a } = q.t;
  yield* q.exec(
    q.orm
      .update(a)
      .set({ endedAt: input.now })
      .where(and(eq(a.issueVmId, input.issueVmId), isNull(a.endedAt))),
  );
}

export function* issueVmAwakeIntervalsSteps(
  q: Q,
  input: { workspaceId: string; memberUserId?: string; from: number; to: number },
) {
  const { issueVmAwake: a, issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        provider: v.provider,
        startedAt: a.startedAt,
        endedAt: a.endedAt,
        hourlyUsd: a.hourlyUsd,
        spec: v.spec,
        provisionedSize: v.provisionedSize,
      })
      .from(a)
      .innerJoin(v, eq(v.id, a.issueVmId))
      .leftJoin(q.t.hetznerAllocation, eq(q.t.hetznerAllocation.vmId, v.id))
      .where(
        and(
          isNull(q.t.hetznerAllocation.vmId),
          eq(v.workspaceId, input.workspaceId),
          input.memberUserId === undefined ? undefined : memberIssueVmWhere(q, input.memberUserId),
          lt(a.startedAt, input.to),
          or(isNull(a.endedAt), gt(a.endedAt, input.from)),
        ),
      ),
  );
  return rows;
}

export type IssueVmSpendSettings = { monthlyLimitUsd: number; memberMonthlyLimitUsd: number };

export function* issueVmSpendSettingsSteps(q: Q, workspaceId: string) {
  const { issueVmSpend: s } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select({
          monthlyLimitUsd: s.monthlyLimitUsd,
          memberMonthlyLimitUsd: s.memberMonthlyLimitUsd,
        })
        .from(s)
        .where(eq(s.workspaceId, workspaceId)),
    )) ?? null
  );
}

export function* recentIssueVmWorkspacesSteps(
  q: Q,
  { provider, since }: { provider: string; since: number },
) {
  const { issueVm: vm } = q.t;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ workspaceId: vm.workspaceId })
      .from(vm)
      .where(and(eq(vm.provider, provider), gte(vm.createdAt, since))),
  );
  return rows.map((row) => row.workspaceId);
}

export function* saveIssueVmSpendSettingsSteps(
  q: Q,
  input: {
    workspaceId: string;
    changes: Partial<IssueVmSpendSettings>;
    defaultLimitUsd: number;
    updatedBy: string;
    now: number;
  },
) {
  yield* lockVmAllocationBudgetSteps(q, input.workspaceId);
  const set = { ...input.changes, updatedBy: input.updatedBy, updatedAt: input.now };
  yield* q.exec(
    q.orm
      .insert(q.t.issueVmSpend)
      .values({ workspaceId: input.workspaceId, monthlyLimitUsd: input.defaultLimitUsd, ...set })
      .onConflictDoUpdate({
        target: q.t.issueVmSpend.workspaceId,
        set,
      }),
  );
}

export function* setIssueVmRunnerSteps(
  q: Q,
  input: { id: string; runnerId: string; generation?: number },
) {
  const { issueVm: v } = q.t;
  const owned =
    input.generation === undefined
      ? eq(v.id, input.id)
      : and(eq(v.id, input.id), eq(v.generation, input.generation), eq(v.operation, "create"));
  const rows = yield* q.all(
    q.orm.update(v).set({ runnerId: input.runnerId }).where(owned).returning({ id: v.id }),
  );
  return rows.length === 1;
}

export function* executionIssueVmSteps(q: Q, executionId: string): Steps<IssueVm | null> {
  const { issueVm: v } = q.t;
  const row = yield* q.one(q.orm.select().from(v).where(eq(v.executionId, executionId)));
  return row ? vmOf(row) : null;
}

/* Invariant: Counts the VMs of executions under a lock of the workspace, so two control planes never both take the last place. One that its provider won't delete stops counting, as in `issueVmsInUseSteps`. */
export function* countExecutionIssueVmsSteps(
  q: Q,
  input: { workspaceId: string; since: number },
): Steps<{ on: number; made: number }> {
  const { issueVm: v } = q.t;
  yield* lockWorkspaceExecutionVmsSteps(q, input.workspaceId);
  const on = sql<number>`count(*) FILTER (WHERE ${and(
    or(notInArray(v.state, ENDED_STATES), and(eq(v.state, "failed"), isNull(v.deletedAt))),
    lt(v.deleteFailures, ISSUE_VM_DELETE_MAX_FAILURES),
  )})::int`;
  const made = sql<number>`count(*) FILTER (WHERE ${gte(v.createdAt, input.since)})::int`;
  const row = yield* q.one(
    q.orm
      .select({ on, made })
      .from(v)
      .where(and(eq(v.workspaceId, input.workspaceId), isNotNull(v.executionId))),
  );
  return row ?? { on: 0, made: 0 };
}

function* lockWorkspaceExecutionVmsSteps(q: Q, workspaceId: string) {
  const key = JSON.stringify(["execution-vms", workspaceId]);
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

/* Invariant: Called where an execution ends, in the same transaction. The sweep deletes the VM, also one that its provider still makes. */
export function* releaseExecutionIssueVmSteps(q: Q, executionId: string, now: number) {
  const { issueVm: v } = q.t;
  yield* q.exec(
    q.orm
      .update(v)
      .set({ want: "asleep", wantAt: now, releasedAt: now })
      .where(and(eq(v.executionId, executionId), isNull(v.releasedAt))),
  );
}

export function* setIssueVmProvisionedSizeSteps(
  q: Q,
  {
    id,
    generation,
    size,
  }: { id: string; generation: number; size: NonNullable<IssueVm["provisionedSize"]> },
) {
  const { issueVm: v } = q.t;
  yield* q.exec(
    q.orm
      .update(v)
      .set({ provisionedSize: size })
      .where(and(eq(v.id, id), eq(v.generation, generation), eq(v.operation, "create"))),
  );
}

export function* markIssueVmPackagesSteps(
  q: Q,
  { id, generation, now }: { id: string; generation: number; now: number },
) {
  const { issueVm: v } = q.t;
  yield* q.exec(
    q.orm
      .update(v)
      .set({ packagesAt: now })
      .where(and(eq(v.id, id), eq(v.generation, generation), eq(v.operation, "create"))),
  );
}

export function* setIssueVmProviderIdSteps(
  q: Q,
  input: { id: string; providerVmId: string; now: number; imageFallback?: boolean },
) {
  const { issueVm: v } = q.t;
  yield* q.exec(
    q.orm
      .update(v)
      .set({
        providerVmId: input.providerVmId,
        providerVmAt: sql`coalesce(${v.providerVmAt}, ${input.now}::bigint)`,
        ...(input.imageFallback === undefined ? {} : { imageFallback: input.imageFallback }),
      })
      .where(eq(v.id, input.id)),
  );
}

export function* issueVmProviderIdSteps(q: Q, id: string) {
  const { issueVm: v } = q.t;
  const row = yield* q.one(q.orm.select({ id: v.providerVmId }).from(v).where(eq(v.id, id)));
  return row?.id ?? null;
}

export function* undeletedFailedIssueVmsSteps(q: Q) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(v)
      .where(and(eq(v.state, "failed"), isNull(v.deletedAt)))
      .orderBy(v.id),
  );
  return rows.map(vmOf);
}

export function* moveFailedIssueVmToDeletingSteps(
  q: Q,
  input: { id: string; generation: number; now: number },
) {
  const { issueVm: v } = q.t;
  const before = statesBefore("deleting", ["failed"]);
  const rows = yield* q.all(
    q.orm
      .update(v)
      .set({
        state: "deleting",
        stateAt: input.now,
        operation: null,
        deadlineAt: null,
        generation: input.generation + 1,
      })
      .where(
        and(
          eq(v.id, input.id),
          eq(v.generation, input.generation),
          inArray(v.state, before),
          isNull(v.deletedAt),
        ),
      )
      .returning({ id: v.id }),
  );
  if (!rows.length) yield* reportRefusedMoveSteps(q, { ...input, to: "deleting", before });
  return rows.length === 1;
}

/* Why: A provider can finish making a VM after Paws deleted it. That one costs money, so it is deleted once more. */
export function* deleteLateIssueVmSteps(q: Q, input: { id: string; now: number }) {
  const { issueVm: v } = q.t;
  const { id, now } = input;
  const generation = sql`${v.generation} + 1`;
  const deleted = yield* q.one(
    q.orm
      .update(v)
      .set({
        ...{ state: "deleting", stateAt: now, deletedAt: null, operation: null, deadlineAt: null },
        releasedAt: sql`coalesce(${v.releasedAt}, ${now}::bigint)`,
        generation,
      })
      .where(
        and(
          eq(v.id, id),
          inArray(v.state, statesBefore("deleting", ENDED_STATES)),
          isNotNull(v.deletedAt),
        ),
      )
      .returning({ id: v.id }),
  );
  if (deleted) return true;
  /* Why: A delete that is on its way may not have seen the VM. Without its generation it can't end the row. */
  const again = yield* q.one(
    q.orm
      .update(v)
      .set({ generation, deadlineAt: null })
      .where(and(eq(v.id, id), inArray(v.state, ["deleting", "failed"]), isNull(v.deletedAt)))
      .returning({ id: v.id }),
  );
  return Boolean(again);
}

export function* markFailedIssueVmGoneSteps(
  q: Q,
  input: { id: string; generation: number; now: number },
) {
  const { issueVm: v } = q.t;
  const { id, generation, now } = input;
  yield* q.exec(
    q.orm
      .update(v)
      .set({ deletedAt: now })
      .where(
        and(
          ...[eq(v.id, id), eq(v.generation, generation)],
          ...[eq(v.state, "failed"), isNull(v.deletedAt)],
        ),
      ),
  );
}

export function* liveIssueVmItemsSteps(q: Q) {
  const { issueVm: v, workItem: i } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ vm: v, itemState: i.state, itemStateSince: itemStateSinceSql(q) })
      .from(v)
      .innerJoin(i, eq(i.id, v.itemId))
      .where(and(notInArray(v.state, [...ENDED_STATES, "deleting"]), isNull(v.releasedAt)))
      .orderBy(v.id),
  );
  return rows.map((row) => ({ ...row, vm: vmOf(row.vm) as IssueVm & { itemId: string } }));
}

/* Why: The runner of every issue VM that may still be running, with the item that owns it ("" once released, or when an execution owns it). A failed VM counts until it is deleted, because Paws can mark a VM failed while its machine is awake and its runner still connected. */
export function* issueVmRunnersSteps(q: Q) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ itemId: v.itemId, runnerId: v.runnerId, releasedAt: v.releasedAt })
      .from(v)
      .where(
        and(
          or(notInArray(v.state, ENDED_STATES), and(eq(v.state, "failed"), isNull(v.deletedAt))),
          isNotNull(v.runnerId),
        ),
      ),
  );
  return rows.map(({ itemId, runnerId, releasedAt }) => ({
    itemId: releasedAt === null ? (itemId ?? "") : "",
    runnerId: runnerId!,
  }));
}

export function* issueVmsToDeleteSteps(q: Q, input: { asleepBefore: number }) {
  const { issueVm: v, workItem: i } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ vm: v })
      .from(v)
      .leftJoin(i, eq(i.id, v.itemId))
      .where(
        and(
          eq(v.state, "asleep"),
          eq(v.want, "asleep"),
          isNull(v.operation),
          or(
            lte(v.stateAt, input.asleepBefore),
            isNotNull(v.releasedAt),
            inArray(i.state, FINISHED_ITEM_STATES),
          ),
        ),
      )
      .orderBy(v.id)
      .for("update", { of: [v], skipLocked: true }),
  );
  return readableRows(rows, (row) => vmOf(row.vm), "issueVmsToDelete");
}

export function* deletingIssueVmsSteps(q: Q) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(q.orm.select().from(v).where(eq(v.state, "deleting")).orderBy(v.id));
  return readableRows(rows, vmOf, "deletingIssueVms");
}

export function* failingIssueVmDeletesSteps(q: Q, workspaceId: string) {
  const { issueVm: v } = q.t;
  return yield* q.all(
    q.orm
      .select({
        id: v.id,
        itemId: v.itemId,
        memberUserId: v.memberUserId,
        provider: v.provider,
        failure: v.failure,
        since: v.stateAt,
        retryAt: v.deadlineAt,
      })
      .from(v)
      .where(and(eq(v.workspaceId, workspaceId), eq(v.state, "deleting"), isNotNull(v.failure)))
      .orderBy(v.id),
  );
}

/* Invariant: A VM past the failed-delete limit is left at its provider: its item and budget place are free, and Paws keeps retrying its delete. */
export function* stuckIssueVmDeletesSteps(q: Q, workspaceId: string) {
  const { issueVm: v } = q.t;
  return yield* q.all(
    q.orm
      .select({
        id: v.id,
        itemId: v.itemId,
        memberUserId: v.memberUserId,
        provider: v.provider,
        failure: v.failure,
        deleteFailures: v.deleteFailures,
        releasedAt: v.releasedAt,
        stateAt: v.stateAt,
        retryAt: v.deadlineAt,
      })
      .from(v)
      .where(
        and(
          eq(v.workspaceId, workspaceId),
          eq(v.state, "deleting"),
          gte(v.deleteFailures, ISSUE_VM_DELETE_MAX_FAILURES),
        ),
      )
      .orderBy(v.id),
  );
}

export function* itemIssueVmAttemptRowsSteps(
  q: Q,
  itemId: string,
  limit = 10,
): Steps<IssueVmAttemptRow[]> {
  const { issueVm: v, runner: r } = q.t;
  const host = alias(r, "host_runner");
  const total =
    (yield* q.one(q.orm.select({ n: count() }).from(v).where(eq(v.itemId, itemId))))?.n ?? 0;
  const rows = yield* q.all(
    q.orm
      .select({
        id: v.id,
        provider: v.provider,
        spec: v.spec,
        state: v.state,
        operation: v.operation,
        createdAt: v.createdAt,
        stateAt: v.stateAt,
        deletedAt: v.deletedAt,
        releasedAt: v.releasedAt,
        providerVmAt: v.providerVmAt,
        packagesAt: v.packagesAt,
        tokenMintedAt: v.tokenMintedAt,
        failure: v.failure,
        providerProgress: v.providerProgress,
        runnerName: r.name,
        runnerEnrolledAt: r.createdAt,
        hostName: host.name,
      })
      .from(v)
      .leftJoin(r, eq(r.id, v.runnerId))
      .leftJoin(host, eq(host.id, v.hostRunnerId))
      .where(eq(v.itemId, itemId))
      .orderBy(desc(v.createdAt), desc(v.id))
      .limit(limit),
  );
  return rows.reverse().map((row, index, all): IssueVmAttemptRow => ({
    ...storedRow(v, row, row.id, ["state"]),
    operation: row.operation as IssueVmOperation | null,
    attempt: Number(total) - all.length + index + 1,
  }));
}

export type IssueVmAttemptRow = {
  id: string;
  attempt: number;
  provider: IssueVmProvider;
  spec: IssueVmSpec | null;
  state: IssueVmState;
  operation: IssueVmOperation | null;
  createdAt: number;
  stateAt: number;
  deletedAt: number | null;
  releasedAt: number | null;
  providerVmAt: number | null;
  packagesAt: number | null;
  tokenMintedAt: number | null;
  failure: string | null;
  providerProgress: IssueVmProviderProgress | null;
  runnerName: string | null;
  runnerEnrolledAt: number | null;
  hostName: string | null;
};

export type ItemIssueVmRuntime = {
  id: string;
  itemId: string;
  workspaceId: string;
  provider: string;
  state: string;
  createdAt: number;
  stateAt: number;
  deletedAt: number | null;
  spec: IssueVmSpec | null;
  provisionedSize: (Omit<IssueVmSpec, "packages" | "diskGb"> & { diskGb: number }) | null;
  awake: { id: string; startedAt: number; endedAt: number | null; hourlyUsd: number | null }[];
};

export function* listItemIssueVmRuntimeSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<ItemIssueVmRuntime[]> {
  if (itemIds.length === 0) return [];
  const { issueVm: vm, issueVmAwake: awake } = q.t;
  const vms = yield* q.all(
    q.orm
      .select({
        id: vm.id,
        itemId: sql<string>`${vm.itemId}`,
        workspaceId: vm.workspaceId,
        provider: vm.provider,
        state: vm.state,
        createdAt: vm.createdAt,
        stateAt: vm.stateAt,
        deletedAt: vm.deletedAt,
        spec: vm.spec,
        provisionedSize: vm.provisionedSize,
      })
      .from(vm)
      .where(inArray(vm.itemId, [...itemIds]))
      .orderBy(vm.createdAt, vm.id),
  );
  if (vms.length === 0) return [];
  const intervals = yield* q.all(
    q.orm
      .select({
        id: awake.id,
        issueVmId: awake.issueVmId,
        startedAt: awake.startedAt,
        endedAt: awake.endedAt,
        hourlyUsd: awake.hourlyUsd,
      })
      .from(awake)
      .where(
        inArray(
          awake.issueVmId,
          vms.map((row) => row.id),
        ),
      )
      .orderBy(awake.startedAt, awake.id),
  );
  const byVm = Map.groupBy(intervals, (row) => row.issueVmId);
  return vms.map((row) => ({
    ...row,
    spec: row.spec ?? null,
    provisionedSize: row.provisionedSize ?? null,
    awake: (byVm.get(row.id) ?? []).map(({ issueVmId: _, ...interval }) => interval),
  }));
}
