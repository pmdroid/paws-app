import { and, eq, getTableColumns, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { checkVmProviderState, type VmProviderState } from "./vm-provider";
import { type Q, type Db } from "./db";
import { jsonText } from "./json-text";

export const MEMBER_VM_DELETE_STEPS = ["drain", "tailnet", "revoke", "destroy", "clear"] as const;
export type MemberVmDeleteStep = (typeof MEMBER_VM_DELETE_STEPS)[number];

export const MEMBER_VM_STEPS = ["create", "install", "enroll", "health", "ready"] as const;
export type MemberVmStep = (typeof MEMBER_VM_STEPS)[number];

export type MemberVmProvider = "exe-dev" | "boat";

export type MemberVmReportedSize = {
  vcpus: number | null;
  memoryGb: number | null;
  diskGb: number | null;
};

export type MemberVm = {
  providerState?: VmProviderState | null;
  id: string;
  workspaceId: string;
  userId: string;
  vmName: string;
  pool: string | null;
  provider: MemberVmProvider;
  providerVmId: string | null;
  step: MemberVmStep;
  failure: string | null;
  runnerId: string | null;
  stepStartedAt: number;
  createRequestedAt: number | null;
  installStartedAt: number | null;
  tokenExpiresAt: number | null;
  installAt: number | null;
  enrollAt: number | null;
  healthAt: number | null;
  readyAt: number | null;
  createdAt: number;
  updatedAt: number;
  deleteStep: MemberVmDeleteStep | null;
  deleteRunnerId: string | null;
  deleteRequestedBy: string | null;
  deleteForce: number;
  deleteStepStartedAt: number | null;
  deleteAt: string | null;
  deleteFailure: string | null;
  deleteBlocked: string | null;
  enrollmentsTracked: number;
};

function columns(q: Q) {
  const { memberVm: m } = q.t;
  return {
    ...getTableColumns(m),
    deleteAt: jsonText(m.deleteAt) as SQL<string | null>,
    deleteBlocked: jsonText(m.deleteBlocked) as SQL<string | null>,
  };
}

export function* memberVmByIdSteps(q: Q, id: string) {
  const { memberVm: m } = q.t;
  const row = yield* q.one(q.orm.select(columns(q)).from(m).where(eq(m.id, id)));
  return (row ?? null) as MemberVm | null;
}

export function* workspaceMemberVmsSteps(q: Q, workspaceId: string) {
  const { memberVm: m } = q.t;
  const rows = yield* q.all(
    q.orm
      .select(columns(q))
      .from(m)
      .where(eq(m.workspaceId, workspaceId))
      .orderBy(m.createdAt, m.id),
  );
  return rows as MemberVm[];
}

export function* memberVmReportedSizesSteps(q: Q, workspaceId: string, ids: string[]) {
  if (ids.length === 0) return new Map<string, MemberVmReportedSize>();
  const { memberVm: m, runnerHostStatus: host } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        id: m.id,
        vcpus: host.cpuCount,
        memoryBytes: host.memoryTotalBytes,
        diskBytes: host.diskTotalBytes,
      })
      .from(m)
      .innerJoin(host, eq(m.runnerId, host.runnerId))
      .where(and(eq(m.workspaceId, workspaceId), inArray(m.id, ids))),
  );
  const gib = 1024 ** 3;
  return new Map<string, MemberVmReportedSize>(
    rows.map(({ id, vcpus, memoryBytes, diskBytes }) => [
      id,
      {
        vcpus,
        memoryGb: memoryBytes === null ? null : Math.round(memoryBytes / gib),
        diskGb: diskBytes === null ? null : Math.round(diskBytes / gib),
      },
    ]),
  );
}

export function* memberVmProviderIdSteps(q: Q, name: string) {
  const { memberVm: m } = q.t;
  const row = yield* q.one(q.orm.select({ id: m.providerVmId }).from(m).where(eq(m.vmName, name)));
  return row?.id ?? null;
}

export async function memberVmProviderId(store: Db, name: string): Promise<string | null> {
  return store.run((q) => memberVmProviderIdSteps(q, name));
}

type NewMemberVm = {
  providerState?: VmProviderState;
  id: string;
  workspaceId: string;
  userId: string;
  vmName: string;
  pool: string | null;
  provider?: string;
  now: number;
};

export function* insertMemberVmSteps(q: Q, input: NewMemberVm) {
  const { now, ...row } = input;
  checkVmProviderState(row.providerState);
  yield* q.exec(
    q.orm
      .insert(q.t.memberVm)
      .values({ ...row, step: "create", stepStartedAt: now, createdAt: now, updatedAt: now }),
  );
}

export function* memberVmProvidersSteps(q: Q) {
  const { memberVm: m } = q.t;
  const rows = yield* q.all(q.orm.selectDistinct({ provider: m.provider }).from(m));
  return rows.map((row) => row.provider as MemberVmProvider);
}

export function* failMemberVmStepSteps(
  q: Q,
  input: { id: string; step: string; failure: string; now: number },
) {
  const { memberVm: m } = q.t;
  yield* q.exec(
    q.orm
      .update(m)
      .set({ failure: input.failure, updatedAt: input.now })
      .where(and(eq(m.id, input.id), eq(m.step, input.step), isNull(m.deleteStep))),
  );
}

export function* beginMemberVmDeleteSteps(
  q: Q,
  input: { id: string; requestedBy: string; force: number; now: number },
) {
  const { memberVm: m } = q.t;
  const { id, requestedBy, force, now } = input;
  yield* q.exec(
    q.orm
      .update(m)
      .set({
        deleteStep: "drain",
        deleteRunnerId: sql`${m.runnerId}`,
        deleteRequestedBy: requestedBy,
        deleteForce: force,
        deleteStepStartedAt: now,
        deleteAt: { drain: now },
        deleteFailure: null,
        deleteBlocked: null,
        updatedAt: now,
      })
      .where(eq(m.id, id)),
  );
}

export function* retryMemberVmDeleteSteps(q: Q, id: string, force: number, now: number) {
  const { memberVm: m } = q.t;
  const greatest = sql`GREATEST`;
  yield* q.exec(
    q.orm
      .update(m)
      .set({
        deleteFailure: null,
        deleteBlocked: null,
        deleteForce: sql`${greatest}(${m.deleteForce}, ${force})`,
        deleteStepStartedAt: now,
        updatedAt: now,
      })
      .where(eq(m.id, id)),
  );
}
