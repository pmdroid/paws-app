import { lockVmAllocationBudgetSteps } from "./vm-allocations";
import { itemVisibleSql } from "./visible-items";
import { itemKeySql } from "./item-key";
import { itemStateSinceSql } from "./item-state-since";
import type { IssueVmProviderProgress, IssueVmSpec } from "./schema-pg/issue-vms";
import {
  type AnyColumn,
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
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { TERMINAL_WORK_ITEM_STATES, ulid } from "../core";
import { type Q, type Steps } from "./db";
import type { WorkPayer } from "./work-payer";
import { auditWorkspaceAccessSteps } from "./workspace";

import { checkVmProviderState, type VmProviderState } from "./vm-provider";
export type IssueVmProvider = string;

export const ISSUE_VM_STATES = [
  "creating",
  "awake",
  "asleep",
  "unknown",
  "deleting",
  "deleted",
  "failed",
] as const;
export type IssueVmState = (typeof ISSUE_VM_STATES)[number];

const ENDED_STATES: IssueVmState[] = ["deleted", "failed"];
export const ISSUE_VM_KEEP_ITEM_STATES = ["running", "verifying", "recovering", "queued"];
// Why: A quick answer then costs no sleep and wake.
export const ISSUE_VM_ANSWER_GRACE_MS = 5 * 60_000;
const REUSED_ACTION = "issue_vm_reused";

export type { IssueVmProviderProgress, IssueVmSpec, ProbeProfile } from "./schema-pg/issue-vms";

export type IssueVm = {
  id: string;
  workspaceId: string;
  itemId: string;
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
  operation: IssueVmOperation | null;
  deadlineAt: number | null;
  generation: number;
  failure: string | null;
  providerProgress?: IssueVmProviderProgress | null;
  releasedAt?: number | null;
  spec?: IssueVmSpec | null;
  provisionedSize?: { vcpus: number; memoryGb: number; diskGb: number } | null;
};

export type IssueVmOperation = "create" | "wake" | "sleep";

export type NewIssueVm = {
  providerState?: VmProviderState;
  id?: string;
  workspaceId: string;
  itemId: string;
  memberUserId: string;
  provider: IssueVmProvider;
  hostRunnerId?: string | null;
  spec?: IssueVmSpec | null;
  now: number;
};

export function* insertIssueVmSteps(q: Q, input: NewIssueVm) {
  const { now, hostRunnerId, id = ulid(now), ...row } = input;
  checkVmProviderState(input.providerState);
  yield* q.exec(
    q.orm.insert(q.t.issueVm).values({
      ...row,
      id,
      hostRunnerId: hostRunnerId ?? null,
      state: "creating",
      createdAt: now,
      stateAt: now,
    }),
  );
  return id;
}

export function* listIssueVmsSteps(
  q: Q,
  workspaceId: string,
  failedSince: number,
  sessionIds: readonly string[] | undefined,
) {
  const { issueVm: vm, workItem: item, workspaceUser: member, runner } = q.t;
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
        identifier: itemKeySql(item),
        title: item.title,
        memberName: member.name,
        hostRunnerName: host.name,
        runnerName: runner.name,
        runnerId: runner.id,
      })
      .from(vm)
      .innerJoin(item, eq(item.id, vm.itemId))
      .innerJoin(member, eq(member.id, vm.memberUserId))
      .leftJoin(host, eq(host.id, vm.hostRunnerId))
      .leftJoin(runner, eq(runner.id, vm.runnerId))
      .where(
        and(
          eq(vm.workspaceId, workspaceId),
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
export function* issueVmByIdSteps(q: Q, id: string) {
  const { issueVm: v } = q.t;
  const row = yield* q.one(q.orm.select().from(v).where(eq(v.id, id)));
  return (row ?? null) as IssueVm | null;
}

export function* updateLiveIssueVmStateSteps(
  q: Q,
  input: { id: string; state: IssueVmState; now: number },
) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(v)
      .set({
        state: input.state,
        stateAt: input.now,
        ...(input.state === "deleted" ? { deletedAt: input.now } : {}),
      })
      .where(and(eq(v.id, input.id), notInArray(v.state, ENDED_STATES)))
      .returning({ id: v.id }),
  );
  return rows.length;
}

export function* lockIssueVmSteps(q: Q, id: string) {
  const { issueVm: v } = q.t;
  const row = yield* q.one(q.orm.select().from(v).where(eq(v.id, id)).for("update"));
  return (row ?? null) as IssueVm | null;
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
  return (row ?? null) as IssueVmPhaseRow | null;
}

export const DEDICATED_CHECK_RUNNER_REQUIRED =
  "Check plugins require this work's awake dedicated VM; shared runners are not supported.";

/* Invariant: Check plugins inspect a mutable checkout owned exclusively by this
 * item. The existing issue-VM slot capacity is one, unlike shared runners. */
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

function issueVmSpecObject(spec: AnyColumn) {
  return sql`(CASE jsonb_typeof(${spec})
    WHEN 'object' THEN ${spec}
    WHEN 'string' THEN (${spec} #>> '{}')::jsonb
  END)`;
}

export function* reusableIssueVmSteps(
  q: Q,
  input: NewIssueVm & {
    spec: IssueVmSpec;
    asleepAfter: number;
    claim: boolean;
    paidBy: WorkPayer;
  },
) {
  const { issueVm: v, workItem: i, runner: r } = q.t;
  const query = q.orm
    .select({
      id: v.id,
      itemId: v.itemId,
      generation: v.generation,
      provisionedSize: v.provisionedSize,
    })
    .from(v)
    .innerJoin(i, eq(i.id, v.itemId))
    .innerJoin(r, eq(r.id, v.runnerId))
    .where(
      and(
        eq(v.workspaceId, input.workspaceId),
        eq(v.memberUserId, input.memberUserId),
        eq(v.provider, input.provider),
        sql`(${issueVmSpecObject(v.spec)} - 'probeAgent' - 'probeProfiles') = ${JSON.stringify(issueVmBuild(input.spec))}::text::jsonb`,
        eq(v.state, "asleep"),
        eq(v.want, "asleep"),
        gt(v.stateAt, input.asleepAfter),
        isNull(v.operation),
        isNull(v.deletedAt),
        isNull(r.revokedAt),
        ne(r.status, "revoked"),
        ne(v.itemId, input.itemId),
        // Security: A VM keeps the accounts it was given, so it passes only to work with the same payer.
        sql`coalesce(${i.paidBy}, 'member') = ${input.paidBy}`,
        or(notInArray(i.state, ISSUE_VM_KEEP_ITEM_STATES), isNotNull(v.releasedAt)),
      ),
    )
    .orderBy(desc(inArray(i.state, TERMINAL_WORK_ITEM_STATES)!), desc(v.stateAt), v.id)
    .limit(1);
  return yield* q.one(
    input.claim ? query.for("update", { of: [v, i, r], skipLocked: true }) : query,
  );
}

export function* reuseIssueVmSteps(
  q: Q,
  input: NewIssueVm & { spec: IssueVmSpec } & Pick<IssueVmSpec, "probeAgent" | "probeProfiles">,
  candidate: { id: string; itemId: string; generation: number },
) {
  const { issueVm: v } = q.t;
  const live = alias(v, "destination_vm");
  const row = yield* q.one(
    q.orm
      .update(v)
      .set({
        itemId: input.itemId,
        spec: {
          ...issueVmBuild(input.spec),
          ...(input.probeAgent ? { probeAgent: input.probeAgent } : {}),
          ...(input.probeProfiles ? { probeProfiles: input.probeProfiles } : {}),
        },
        want: "awake",
        stateAt: input.now,
        releasedAt: null,
        generation: candidate.generation + 1,
      })
      .where(
        and(
          eq(v.id, candidate.id),
          eq(v.generation, candidate.generation),
          notExists(
            q.orm
              .select({ id: live.id })
              .from(live)
              .where(
                and(
                  eq(live.itemId, input.itemId),
                  notInArray(live.state, ENDED_STATES),
                  isNull(live.releasedAt),
                ),
              ),
          ),
        ),
      )
      .returning({ id: v.id }),
  );
  if (!row) return false;
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.memberUserId,
    action: REUSED_ACTION,
    subject: `${row.id}:${input.itemId}`,
    now: input.now,
  });
  return true;
}

export function* issueVmWasReusedSteps(q: Q, vm: IssueVm) {
  const { workspaceAccessAudit: audit } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: audit.id })
      .from(audit)
      .where(
        and(
          eq(audit.workspaceId, vm.workspaceId),
          eq(audit.action, REUSED_ACTION),
          eq(audit.subject, `${vm.id}:${vm.itemId}`),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

export type IssueVmMove = Partial<
  Pick<IssueVm, "state" | "operation" | "deadlineAt" | "failure" | "providerState">
>;

export function* moveIssueVmSteps(
  q: Q,
  input: { id: string; generation: number; set: IssueVmMove; now: number },
) {
  const { issueVm: v } = q.t;
  const { state, ...rest } = input.set;
  checkVmProviderState(rest.providerState);
  const rows = yield* q.all(
    q.orm
      .update(v)
      .set({
        ...rest,
        ...(state === undefined ? {} : { state, stateAt: input.now }),
        ...(state === "deleted" ? { deletedAt: input.now } : {}),
        generation: input.generation + 1,
      })
      .where(
        and(
          eq(v.id, input.id),
          eq(v.generation, input.generation),
          notInArray(v.state, ENDED_STATES),
        ),
      )
      .returning({ id: v.id }),
  );
  return rows.length > 0;
}

const CREATE_UNNEEDED_ITEM_STATES: string[] = [...TERMINAL_WORK_ITEM_STATES, "failed"];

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
      : found!.itemState !== null && CREATE_UNNEEDED_ITEM_STATES.includes(found!.itemState)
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
        .where(where),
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

export function* releaseIssueVmSteps(q: Q, input: { id: string; now: number }) {
  const { issueVm: v, runnerWork: w, runnerHelper: h, runnerReservation: r } = q.t;
  const { runnerCommand: c, runnerRepositoryCommand: rc } = q.t;
  const { agentSessionSnapshot: snap } = q.t;
  const used = [
    q.orm
      .select({ id: c.id })
      .from(c)
      .where(and(eq(c.runnerId, v.runnerId), isNotNull(c.runId))),
    q.orm.select({ id: rc.id }).from(rc).where(eq(rc.runnerId, v.runnerId)),
    q.orm.select({ id: snap.runId }).from(snap).where(eq(snap.runnerId, v.runnerId)),
    q.orm.select({ id: w.runId }).from(w).where(eq(w.runnerId, v.runnerId)),
    q.orm.select({ id: h.id }).from(h).where(eq(h.runnerId, v.runnerId)),
    q.orm.select({ id: r.runId }).from(r).where(eq(r.runnerId, v.runnerId)),
  ].map((rows) => notExists(rows));
  const rows = yield* q.all(
    q.orm
      .update(v)
      .set({ want: "asleep", releasedAt: input.now })
      .where(
        and(
          eq(v.id, input.id),
          isNull(v.releasedAt),
          or(
            and(eq(v.state, "creating"), isNull(v.runnerId)),
            and(eq(v.state, "awake"), isNotNull(v.runnerId), ...used),
          ),
        ),
      )
      .returning({ id: v.id }),
  );
  return rows.length > 0;
}

export function* setIssueVmWantSteps(q: Q, input: { id: string; want: IssueVm["want"] }) {
  const { issueVm: v } = q.t;
  yield* q.exec(q.orm.update(v).set({ want: input.want }).where(eq(v.id, input.id)));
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

export function* deletingHostIssueVmIdsSteps(q: Q, hostRunnerId: string) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: v.id })
      .from(v)
      .where(and(eq(v.hostRunnerId, hostRunnerId), eq(v.state, "deleting")))
      .orderBy(v.id),
  );
  return rows.map((row) => row.id);
}

export function* liveHostIssueVmsSteps(q: Q, hostRunnerId: string) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: v.id, state: v.state, want: v.want, spec: v.spec, operation: v.operation })
      .from(v)
      .where(and(eq(v.hostRunnerId, hostRunnerId), notInArray(v.state, ENDED_STATES)))
      .orderBy(v.id),
  );
  return rows.map((row) => ({
    id: row.id,
    spec: row.spec,
    state: row.state as IssueVmState,
    want: (row.state === "awake" && row.operation === "sleep"
      ? "asleep"
      : row.want) as IssueVm["want"],
  }));
}

export function* reportHostIssueVmUnitsSteps(
  q: Q,
  input: {
    hostRunnerId: string;
    running: string[];
    refused?: { id: string; reason: string }[];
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
  for (const { id, reason } of input.refused ?? [])
    yield* q.exec(
      q.orm
        .update(v)
        .set(
          reason.startsWith("PAWS_APT_FAILURE ")
            ? {
                failure: `Installing issue VM packages failed: ${reason.slice("PAWS_APT_FAILURE ".length)}`,
              }
            : { sleepRefusal: reason, sleepRefusedAt: input.now },
        )
        .where(
          and(
            live,
            eq(v.id, id),
            reason.startsWith("PAWS_APT_FAILURE ") ? eq(v.state, "creating") : undefined,
          ),
        ),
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
  sleepRefusal: string | null;
  sleepRefusedAt: number | null;
  tokenMintedAt: number | null;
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
        sleepRefusal: v.sleepRefusal,
        sleepRefusedAt: v.sleepRefusedAt,
        tokenMintedAt: v.tokenMintedAt,
      })
      .from(v)
      .where(eq(v.id, id)),
  );
  return (row ?? null) as HostIssueVmUnit | null;
}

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
          or(
            ne(v.state, "asleep"),
            isNull(i.state),
            notInArray(i.state, CREATE_UNNEEDED_ITEM_STATES),
          ),
          input.memberUserId === undefined ? undefined : eq(v.memberUserId, input.memberUserId),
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
  return rows as IssueVmGrant[];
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
  return (row ?? null) as IssueVmGrant | null;
}

export function* issueVmStateCountsSteps(q: Q, workspaceId: string) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ memberUserId: v.memberUserId, state: v.state, vms: count() })
      .from(v)
      .where(and(eq(v.workspaceId, workspaceId), notInArray(v.state, ENDED_STATES)))
      .groupBy(v.memberUserId, v.state),
  );
  return rows.map((row) => ({ ...row, state: row.state as IssueVmState, vms: Number(row.vms) }));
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
  input: { workspaceId: string; from: number; to: number },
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
          lt(a.startedAt, input.to),
          or(isNull(a.endedAt), gt(a.endedAt, input.from)),
        ),
      ),
  );
  return rows.map((row) => ({ ...row, provider: row.provider as IssueVmProvider }));
}

export type IssueVmSpendSettings = { monthlyLimitUsd: number };

export function* issueVmSpendSettingsSteps(q: Q, workspaceId: string) {
  const { issueVmSpend: s } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select({ monthlyLimitUsd: s.monthlyLimitUsd })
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

export function* issueVmSnapshotSettingsSteps(q: Q) {
  const { issueVmSpend: s } = q.t;
  return yield* q.all(q.orm.select({ workspaceId: s.workspaceId, snapshots: s.snapshots }).from(s));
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
  const row = yield* q.one(
    q.orm
      .update(v)
      .set({ packagesAt: now })
      .where(and(eq(v.id, id), eq(v.generation, generation), eq(v.operation, "create")))
      .returning({ itemId: v.itemId }),
  );
  return row?.itemId;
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
  return rows as IssueVm[];
}

export function* moveFailedIssueVmToDeletingSteps(
  q: Q,
  input: { id: string; generation: number; now: number },
) {
  const { issueVm: v } = q.t;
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
          eq(v.state, "failed"),
          isNull(v.deletedAt),
        ),
      )
      .returning({ id: v.id }),
  );
  return rows.length === 1;
}

export function* markFailedIssueVmGoneSteps(q: Q, input: { id: string; now: number }) {
  const { issueVm: v } = q.t;
  yield* q.exec(
    q.orm
      .update(v)
      .set({ deletedAt: input.now })
      .where(and(eq(v.id, input.id), eq(v.state, "failed"), isNull(v.deletedAt))),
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
  return rows.map((row) => ({ ...row, vm: row.vm as IssueVm }));
}

/* Why: The runner of every issue VM that may still be running, with the item that owns it ("" once released). A failed VM counts until it is deleted, because Paws can mark a VM failed while its machine is awake and its runner still connected. */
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
    itemId: releasedAt === null ? itemId : "",
    runnerId: runnerId!,
  }));
}

export function* issueVmsToDeleteSteps(q: Q, input: { asleepBefore: number }) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ vm: v })
      .from(v)
      .where(
        and(
          eq(v.state, "asleep"),
          eq(v.want, "asleep"),
          isNull(v.operation),
          lte(v.stateAt, input.asleepBefore),
        ),
      )
      .orderBy(v.id)
      .for("update", { skipLocked: true }),
  );
  return rows.map((row) => row.vm as IssueVm);
}

export function* deletingIssueVmsSteps(q: Q) {
  const { issueVm: v } = q.t;
  const rows = yield* q.all(q.orm.select().from(v).where(eq(v.state, "deleting")).orderBy(v.id));
  return rows as IssueVm[];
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

export function* itemIssueVmAttemptRowsSteps(
  q: Q,
  itemId: string,
  limit = 10,
): Steps<IssueVmAttemptRow[]> {
  const { issueVm: v, runner: r, workspaceAccessAudit: audit } = q.t;
  const host = alias(r, "host_runner");
  const total =
    (yield* q.one(q.orm.select({ n: count() }).from(v).where(eq(v.itemId, itemId))))?.n ?? 0;
  const rows = yield* q.all(
    q.orm
      .select({
        id: v.id,
        provider: v.provider,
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
  const subjects = rows.map((row) => `${row.id}:${itemId}`);
  const reused = subjects.length
    ? yield* q.all(
        q.orm
          .select({ subject: audit.subject, at: max(audit.createdAt) })
          .from(audit)
          .where(and(eq(audit.action, REUSED_ACTION), inArray(audit.subject, subjects)))
          .groupBy(audit.subject),
      )
    : [];
  const reusedAt = new Map(reused.map((row) => [row.subject, row.at]));
  return rows.reverse().map((row, index, all): IssueVmAttemptRow => ({
    ...row,
    provider: row.provider as IssueVmProvider,
    state: row.state as IssueVmState,
    operation: row.operation as IssueVmOperation | null,
    attempt: Number(total) - all.length + index + 1,
    reusedAt: reusedAt.get(`${row.id}:${itemId}`) ?? null,
  }));
}

export type IssueVmAttemptRow = {
  id: string;
  attempt: number;
  provider: IssueVmProvider;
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
  runnerName: string | null;
  runnerEnrolledAt: number | null;
  hostName: string | null;
  reusedAt: number | null;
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
        itemId: vm.itemId,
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
