import { itemKeySql } from "./item-key";
import {
  aliasedTable,
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  max,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { type Db, type Q, type Steps } from "./db";
import { jsonField, jsonFromText, jsonText } from "./json-text";
import { auditWorkspaceAccessSteps, workspaceMemberUsableWhere } from "./workspace";
import { endRevokedRunnerAuthoritySteps, runnerLeaseCutoff } from "./runner-lease";
import { emitJobReady } from "./jobs";
import {
  issueVmByIdSteps,
  issueVmProviderIdSteps,
  lockIssueVmSteps,
  setIssueVmProviderIdSteps,
  setIssueVmRunnerSteps,
} from "./issue-vms";
import { enqueueRunnerSetupChecksSteps } from "./runner-setup-hold";
import { bindSignedInAccountsToRunnerSteps, boundAgentAccountWhere } from "./agent-accounts";
import {
  conversationsInUseSteps,
  runnerOccupancySteps,
  runnerSlotOccupancySql,
  undeliveredHelperStreakSteps,
  wakeRunnerSlotWaitsSteps,
} from "./runner-capacity";
import type { RunnerAgentUser, RunnerFilesystem } from "../runner-protocol";
import type { RunnerSessionMove } from "./runner-session-moves";
import type { VmHostSettings } from "./vm-hosts";
import { listSkillsSteps, runnerSkillStatesSteps, type RunnerSkillView } from "./skills";
import { listRunnerRuntimesSteps, type RunnerRuntimeStatus } from "./runner-runtimes";
import { listRunnerAgentsSteps, type RunnerAgentView } from "./runner-agents";
import { runnerRepositoryListsSteps, type RunnerRepositoryLists } from "./runner-repositories";
import { runnerSlotCapacitySql } from "./runner-slot-capacity";

export type RunnerRecord = {
  id: string;
  workspaceId: string;
  ownerUserId: string;
  name: string;
  status: "active" | "paused" | "draining" | "revoked";
  fence: number;
  priority: number;
};
type StoredRunnerCertificate = {
  fingerprint: string;
  serial: string;
  pem: string;
  notBefore: number;
  notAfter: number;
};

function runnerColumns({ t: { runner } }: Q) {
  return {
    id: runner.id,
    workspaceId: runner.workspaceId,
    ownerUserId: runner.ownerUserId,
    name: runner.name,
    status: sql<RunnerRecord["status"]>`${runner.status}`,
    fence: runner.fence,
    priority: runner.priority,
  };
}

export async function getRunner(store: Db, id: string): Promise<RunnerRecord | null> {
  return store.run((q) => getRunnerSteps(q, id));
}

export function* getRunnerSteps(q: Q, id: string): Steps<RunnerRecord | null> {
  const { runner } = q.t;
  const row = yield* q.one(q.orm.select(runnerColumns(q)).from(runner).where(eq(runner.id, id)));
  return row ?? null;
}

export function* listRunnersSteps(
  q: Q,
  workspaceId: string,
  createdSince?: number,
): Steps<RunnerRecord[]> {
  const { runner } = q.t;
  return yield* q.all(
    q.orm
      .select(runnerColumns(q))
      .from(runner)
      .where(
        and(
          eq(runner.workspaceId, workspaceId),
          createdSince === undefined ? undefined : gte(runner.createdAt, createdSince),
        ),
      )
      .orderBy(runner.createdAt, runner.id),
  );
}

export type RunnerHostSample = {
  cpuPercent?: number;
  cpuCount?: number;
  memoryTotalBytes?: number;
  memoryAvailableBytes?: number;
  load1?: number;
  load5?: number;
  load15?: number;
  diskTotalBytes?: number;
  diskFreeBytes?: number;
  osId?: string;
  osVersion?: string;
  runnerVersion?: string;
  upgradingTo?: string;
  miseVersion?: string;
  /** Absent when the runner does not report them. */
  strayProcesses?: RunnerStrayProcess[];
  filesystems?: RunnerFilesystem[];
  agentUser?: RunnerAgentUser;
  healthFailure?: string | null;
};

/** A process of the runner user outside the runner's process tree, as last reported. */
export type RunnerStrayProcess = {
  pid: number;
  name: string;
  ageSeconds: number;
  cpuPercent: number;
};

type RunnerOverview = RunnerRecord & {
  isolation: string;
  hasRunWork: boolean;
  /** The owner's display name, so the Runners page can say whose host it is. */
  ownerName: string | null;
  metrics: {
    cpuPercent: number | null;
    cpuCount: number | null;
    memoryTotalBytes: number | null;
    memoryAvailableBytes: number | null;
    load1: number | null;
    load5: number | null;
    load15: number | null;
    diskTotalBytes: number | null;
    diskFreeBytes: number | null;
    /** Null when the runner release does not report them. */
    strayProcesses: RunnerStrayProcess[] | null;
    reportedAt: number;
  } | null;
  os: { id: string | null; version: string | null } | null;
  version: string | null;
  agentUser: RunnerAgentUser | null;
  unhealthy: string | null;
  idle: boolean;
  /** Its last 3 helper commands went unacknowledged past the acknowledgement window. */
  helpersUndelivered: boolean;
  slots: { used: number; total: number };
  /** Desired is set in Paws; applied and ceiling are what the runner last reported. */
  concurrency: { desired: number | null; applied: number; ceiling: number | null } | null;
  conversations: { used: number; total: number } | null;
  /** Sessions holding a live work lease on this runner, oldest first. */
  running: RunnerSession[];
  skills: RunnerSkillView[];
  /** Runtimes mise installed for tasks on this runner, and failed installs, as last reported. */
  runtimes: RunnerRuntimeStatus[];
  /** Coding agent versions as last reported, and the version asked for from the Runners page. */
  codingAgents: RunnerAgentView[];
  repositories: RunnerRepositoryLists;
};

type RunnerSessionPhase = "working" | "closeout" | "fixing" | "merging";
type RunnerSession = {
  runId: string;
  identifier: string;
  title: string;
  phase: RunnerSessionPhase;
  startedAt: number;
  /** The runner can hand it over now: its work lease is live, not only its Closeout slot. */
  movable: boolean;
  /** Its move off this runner; null once it lands on another runner. */
  move: RunnerSessionMove | null;
};

const flag = (condition: SQL | undefined) =>
  sql<number>`CASE WHEN ${condition} THEN 1 ELSE 0 END`.mapWith(Number);

function* listRunnerSessionsSteps(
  q: Q,
  workspaceId: string,
  now: number,
): Steps<Map<string, RunnerSession[]>> {
  const { closeoutProgress, run, runnerSessionMove: move, runnerWork: work, workItem: item } = q.t;
  const cutoff = runnerLeaseCutoff(now);
  const liveLease = and(isNull(work.endedAt), gt(work.leaseUntil, cutoff));
  const stage = jsonField(item.checkpoint, "phase");
  const progress = aliasedTable(closeoutProgress, "p");
  const latestDecision = q.orm
    .select({ decision: progress.decision })
    .from(progress)
    .where(eq(progress.itemId, item.id))
    .orderBy(desc(progress.updatedAt), desc(progress.id))
    .limit(1);
  const rows = yield* q.all(
    q.orm
      .select({
        runnerId: work.runnerId,
        runId: work.runId,
        identifier: itemKeySql(item),
        title: item.title,
        phase: sql<RunnerSessionPhase>`CASE
          WHEN ${item.state}='verifying' OR ${stage}='verifying' THEN 'closeout'
          WHEN ${item.state}='merge_queue' OR ${stage}='merge_queue' THEN 'merging'
          WHEN ${latestDecision}='rejected' THEN 'fixing'
          ELSE 'working'
        END`,
        startedAt: run.createdAt,
        movable: flag(liveLease),
        moveStatus: sql<RunnerSessionMove["status"] | null>`${move.status}`,
        moveReason: move.reason,
      })
      .from(work)
      .innerJoin(run, eq(run.id, work.runId))
      .innerJoin(item, eq(item.id, run.itemId))
      .leftJoin(move, and(eq(move.runId, work.runId), eq(move.runnerId, work.runnerId)))
      .where(
        and(
          or(liveLease, inArray(run.status, ["active", "provisioning"])),
          eq(work.workspaceId, workspaceId),
        ),
      )
      .orderBy(run.createdAt, work.runId),
  );
  const sessions = new Map<string, RunnerSession[]>();
  for (const { runnerId, movable, moveStatus, moveReason, ...session } of rows)
    sessions.set(runnerId, [
      ...(sessions.get(runnerId) ?? []),
      {
        ...session,
        movable: movable === 1,
        move: moveStatus ? { status: moveStatus, reason: moveReason } : null,
      },
    ]);
  return sessions;
}

/** Keeps only the latest host sample per runner. */
export async function recordRunnerHostStatus(
  store: Db,
  runnerId: string,
  sample: RunnerHostSample,
  reportedAt: number,
): Promise<void> {
  await store.run((q) => recordRunnerHostStatusSteps(q, runnerId, sample, reportedAt));
}

export function* recordRunnerHostStatusSteps(
  q: Q,
  runnerId: string,
  sample: RunnerHostSample,
  reportedAt: number,
) {
  const { runnerHostStatus } = q.t;
  const values = {
    cpuPercent: sample.cpuPercent ?? null,
    cpuCount: sample.cpuCount ?? null,
    memoryTotalBytes: sample.memoryTotalBytes ?? null,
    memoryAvailableBytes: sample.memoryAvailableBytes ?? null,
    load1: sample.load1 ?? null,
    load5: sample.load5 ?? null,
    load15: sample.load15 ?? null,
    diskTotalBytes: sample.diskTotalBytes ?? null,
    diskFreeBytes: sample.diskFreeBytes ?? null,
    osId: sample.osId ?? null,
    osVersion: sample.osVersion ?? null,
    runnerVersion: sample.runnerVersion ?? null,
    upgradingTo: sample.upgradingTo ?? null,
    miseVersion: sample.miseVersion ?? null,
    strayProcesses: sample.strayProcesses ? JSON.stringify(sample.strayProcesses) : null,
    filesystems: sample.filesystems ? JSON.stringify(sample.filesystems) : null,
    agentUser: sample.agentUser ?? null,
    healthFailure: sample.healthFailure,
  };
  const {
    runnerId: _runnerId,
    reportedAt: _reportedAt,
    ...stored
  } = getTableColumns(runnerHostStatus);
  const before = yield* q.one(
    q.orm.select(stored).from(runnerHostStatus).where(eq(runnerHostStatus.runnerId, runnerId)),
  );
  values.healthFailure =
    sample.healthFailure === undefined ? (before?.healthFailure ?? null) : sample.healthFailure;
  if (before && Bun.deepEquals(before, values)) return false;
  yield* q.exec(
    q.orm
      .insert(runnerHostStatus)
      .values({ runnerId, ...values, reportedAt })
      .onConflictDoUpdate({ target: runnerHostStatus.runnerId, set: { ...values, reportedAt } }),
  );
  return (
    before?.runnerVersion !== values.runnerVersion || before?.upgradingTo !== values.upgradingTo
  );
}

export type RunnerAgentLimit = { window: string; usedPercent: number; resetsAt: number | null };

export type RunnerAgentUsageReport = {
  runnerId: string;
  agent: string;
  limits: RunnerAgentLimit[];
  observedAt: number;
};

export async function recordRunnerAgentUsage(
  store: Db,
  usage: RunnerAgentUsageReport,
): Promise<void> {
  await store.run((q) => recordRunnerAgentUsageSteps(q, usage));
}

export function* recordRunnerAgentUsageSteps(q: Q, usage: RunnerAgentUsageReport) {
  const { runnerAgentUsage: stored } = q.t;
  const limitsJson = JSON.stringify(usage.limits);
  yield* q.exec(
    q.orm
      .insert(stored)
      .values({
        runnerId: usage.runnerId,
        agent: usage.agent,
        limitsJson,
        observedAt: usage.observedAt,
      })
      .onConflictDoUpdate({
        target: [stored.runnerId, stored.agent],
        set: { limitsJson, observedAt: usage.observedAt },
        setWhere: sql`excluded.observed_at>=${stored.observedAt}`,
      }),
  );
}

export async function runnerAgentUsage(
  store: Db,
  runnerId: string,
  agent: string,
): Promise<{ limits: RunnerAgentLimit[]; observedAt: number } | null> {
  return store.run((q) => runnerAgentUsageSteps(q, runnerId, agent));
}

export function* runnerAgentUsageSteps(q: Q, runnerId: string, agent: string) {
  const { runnerAgentUsage: stored } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ limits: stored.limitsJson, observedAt: stored.observedAt })
      .from(stored)
      .where(and(eq(stored.runnerId, runnerId), eq(stored.agent, agent))),
  );
  return row
    ? { limits: JSON.parse(row.limits) as RunnerAgentLimit[], observedAt: row.observedAt }
    : null;
}

/** Runners with their latest host sample. Idle means no open work and no pending command. */
export async function listRunnerOverview(
  store: Db,
  workspaceId: string,
  now: number,
): Promise<RunnerOverview[]> {
  return store.run((q) => listRunnerOverviewSteps(q, workspaceId, now));
}

export function* listRunnerOverviewSteps(
  q: Q,
  workspaceId: string,
  now: number,
): Steps<RunnerOverview[]> {
  const {
    runner,
    runnerCapacity: capacity,
    runnerCommand: command,
    runnerHelper: helper,
    runnerHostStatus: host,
    runnerWork: work,
    workspaceUser: owner,
  } = q.t;
  const sessions = yield* listRunnerSessionsSteps(q, workspaceId, now);
  const pins = yield* listSkillsSteps(q);
  const conversations = yield* conversationsInUseSteps(
    q,
    (yield* listRunnersSteps(q, workspaceId)).map((entry) => entry.id),
    now,
  );
  const one = { one: sql`1` };
  const onRunner = eq(work.runnerId, runner.id);
  const commandOnRunner = eq(command.runnerId, runner.id);
  const helperOnRunner = eq(helper.runnerId, runner.id);
  const rows = yield* q.all(
    q.orm
      .select({
        ...runnerColumns(q),
        isolation: runner.isolation,
        hasRunWork: flag(
          or(
            exists(q.orm.select(one).from(work).where(onRunner)),
            exists(
              q.orm
                .select(one)
                .from(command)
                .where(
                  and(commandOnRunner, inArray(command.kind, ["run", "review", "check", "task"])),
                ),
            ),
            exists(q.orm.select(one).from(helper).where(helperOnRunner)),
          ),
        ),
        cpuPercent: host.cpuPercent,
        cpuCount: host.cpuCount,
        memoryTotalBytes: host.memoryTotalBytes,
        memoryAvailableBytes: host.memoryAvailableBytes,
        load1: host.load1,
        load5: host.load5,
        load15: host.load15,
        diskTotalBytes: host.diskTotalBytes,
        diskFreeBytes: host.diskFreeBytes,
        osId: host.osId,
        osVersion: host.osVersion,
        runnerVersion: host.runnerVersion,
        strayProcesses: host.strayProcesses,
        agentUser: sql<RunnerAgentUser | null>`${host.agentUser}`,
        healthFailure: host.healthFailure,
        reportedAt: host.reportedAt,
        lastSeenAt: runner.lastSeenAt,
        busy: flag(
          or(
            exists(
              q.orm
                .select(one)
                .from(work)
                .where(and(onRunner, isNull(work.endedAt))),
            ),
            exists(
              q.orm
                .select(one)
                .from(command)
                .where(
                  and(commandOnRunner, isNull(command.acknowledgedAt), gt(command.expiresAt, now)),
                ),
            ),
          ),
        ),
        used: runnerSlotOccupancySql(sql`${runner.id}`, now),
        total: runnerSlotCapacitySql(runner.isolation, capacity.capacity, capacity.desired),
        applied: capacity.capacity,
        ceiling: capacity.ceiling,
        desired: capacity.desired,
        conversation: capacity.conversation,
        ownerName: owner.name,
      })
      .from(runner)
      .leftJoin(host, eq(host.runnerId, runner.id))
      .leftJoin(capacity, eq(capacity.runnerId, runner.id))
      .leftJoin(owner, eq(owner.id, runner.ownerUserId))
      .where(eq(runner.workspaceId, workspaceId))
      .orderBy(runner.createdAt, runner.id),
  );
  const overview: RunnerOverview[] = [];
  for (const row of rows)
    overview.push({
      id: row.id,
      workspaceId: row.workspaceId,
      ownerUserId: row.ownerUserId,
      ownerName: row.ownerName,
      hasRunWork: row.hasRunWork === 1,
      name: row.name,
      status: row.status,
      isolation: row.isolation,
      fence: row.fence,
      priority: row.priority,
      metrics:
        row.reportedAt === null
          ? null
          : {
              cpuPercent: row.cpuPercent,
              cpuCount: row.cpuCount,
              memoryTotalBytes: row.memoryTotalBytes,
              memoryAvailableBytes: row.memoryAvailableBytes,
              load1: row.load1,
              load5: row.load5,
              load15: row.load15,
              diskTotalBytes: row.diskTotalBytes,
              diskFreeBytes: row.diskFreeBytes,
              strayProcesses:
                row.strayProcesses === null
                  ? null
                  : (JSON.parse(row.strayProcesses) as RunnerStrayProcess[]),
              reportedAt: Math.max(row.reportedAt, row.lastSeenAt ?? 0),
            },
      os:
        row.osId === null && row.osVersion === null
          ? null
          : { id: row.osId, version: row.osVersion },
      version: row.runnerVersion,
      agentUser: row.agentUser,
      unhealthy: row.healthFailure,
      idle: row.busy === 0,
      helpersUndelivered: yield* undeliveredHelperStreakSteps(q, row.id, now, 3),
      slots: { used: row.used, total: row.total },
      conversations:
        row.conversation === null
          ? null
          : { used: conversations.get(row.id) ?? 0, total: row.conversation },
      concurrency:
        row.applied === null
          ? null
          : { desired: row.desired, applied: row.applied, ceiling: row.ceiling },
      running: sessions.get(row.id) ?? [],
      skills: yield* runnerSkillStatesSteps(q, row.id, pins),
      runtimes: yield* listRunnerRuntimesSteps(q, row.id),
      codingAgents: yield* listRunnerAgentsSteps(q, row.id),
      repositories: yield* runnerRepositoryListsSteps(q, row.id),
    });
  return overview;
}

export function* runnerForCertificateSteps(
  q: Q,
  fingerprint: string,
  now: number,
): Steps<RunnerRecord | null> {
  const { runner, runnerCertificate: certificate, workspaceMember: member } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: runner.id })
      .from(certificate)
      .innerJoin(runner, eq(runner.id, certificate.runnerId))
      .innerJoin(
        member,
        and(eq(member.workspaceId, runner.workspaceId), eq(member.userId, runner.ownerUserId)),
      )
      .where(
        and(
          eq(certificate.fingerprint, fingerprint),
          isNull(certificate.revokedAt),
          lte(certificate.notBefore, now),
          gt(certificate.acceptedUntil, now),
          isNull(runner.revokedAt),
          ne(runner.status, "revoked"),
          workspaceMemberUsableWhere(member),
        ),
      ),
  );
  return row ? yield* getRunnerSteps(q, row.id) : null;
}

export function* currentRunnerCertificatePemSteps(
  q: Q,
  runnerId: string,
  now: number,
): Steps<string | null> {
  const { runnerCertificate: c } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ pem: c.pem })
      .from(c)
      .where(and(eq(c.runnerId, runnerId), isNull(c.revokedAt), gt(c.acceptedUntil, now)))
      .orderBy(desc(c.notBefore), desc(c.fingerprint))
      .limit(1),
  );
  return row?.pem ?? null;
}

function* insertCertificateSteps(q: Q, runnerId: string, certificate: StoredRunnerCertificate) {
  yield* q.exec(
    q.orm.insert(q.t.runnerCertificate).values({
      fingerprint: certificate.fingerprint,
      serial: certificate.serial,
      runnerId,
      pem: certificate.pem,
      notBefore: certificate.notBefore,
      notAfter: certificate.notAfter,
      acceptedUntil: certificate.notAfter,
    }),
  );
}

type RunnerEnrollmentRequest = {
  id: string;
  tokenHash: string;
  workspaceId: string;
  userId: string;
  name: string;
  expiresAt: number;
  now: number;
  adminRepositories?: readonly string[];
  /** The issue VM this token enrolls; minting one replaces the VM's earlier unused tokens. */
  issueVmId?: string;
  /** Fence for bootstrap credentials transmitted as provider startup data. */
  issueVmGeneration?: number;
  kind?: RunnerEnrollmentKind;
  vmHostSettings?: VmHostSettings;
};

export type RunnerEnrollmentKind = "personal" | "vm_host";

export function* createRunnerEnrollmentSteps(q: Q, input: RunnerEnrollmentRequest) {
  const { runnerEnrollment: enrollment } = q.t;
  if (input.issueVmGeneration !== undefined) {
    const vm = input.issueVmId ? yield* lockIssueVmSteps(q, input.issueVmId) : null;
    if (
      vm?.generation !== input.issueVmGeneration ||
      vm.state !== "creating" ||
      vm.operation !== "create" ||
      vm.deadlineAt === null ||
      input.expiresAt > Math.min(vm.deadlineAt, input.now + 10 * 60_000) ||
      input.expiresAt <= input.now ||
      vm.workspaceId !== input.workspaceId ||
      vm.memberUserId !== input.userId ||
      (vm.releasedAt ?? null) !== null ||
      vm.runnerId !== null ||
      (yield* issueVmProviderIdSteps(q, vm.id)) !== null
    )
      throw new Error("VM enrollment requires the current create operation.");
  }
  yield* q.exec(
    q.orm
      .delete(enrollment)
      .where(and(isNull(enrollment.usedAt), lte(enrollment.expiresAt, input.now))),
  );
  if (input.issueVmId !== undefined)
    yield* q.exec(
      q.orm
        .delete(enrollment)
        .where(and(eq(enrollment.issueVmId, input.issueVmId), isNull(enrollment.usedAt))),
    );
  const pending = yield* q.one(
    q.orm
      .select({ count: count() })
      .from(enrollment)
      .where(
        and(
          eq(enrollment.workspaceId, input.workspaceId),
          isNull(enrollment.usedAt),
          gt(enrollment.expiresAt, input.now),
        ),
      ),
  );
  if (pending!.count >= 100) throw new Error("Too many runner enrollments. Try again shortly.");
  yield* q.exec(
    q.orm.insert(enrollment).values({
      id: input.id,
      tokenHash: input.tokenHash,
      workspaceId: input.workspaceId,
      userId: input.userId,
      name: input.name,
      expiresAt: input.expiresAt,
      adminRepositories: input.adminRepositories === undefined ? null : input.adminRepositories,
      issueVmId: input.issueVmId ?? null,
      issueVmGeneration: input.issueVmGeneration ?? null,
      kind: input.kind ?? "personal",
      vmHostSettings: input.vmHostSettings === undefined ? null : input.vmHostSettings,
    }),
  );
}

/**
 * Confirm the exact issuance in immutable, provider-owned first-boot data under
 * the same create-claim lock that guards consumption. Only the provider driver
 * calls this, after verifying the firewall and exact owned server.
 */
export function* confirmIssueVmStartupSteps(
  q: Q,
  input: {
    issueVmId: string;
    generation: number;
    issuanceId: string;
    providerVmId: string;
    now: number;
  },
) {
  const vm = yield* lockIssueVmSteps(q, input.issueVmId);
  if (
    vm?.generation !== input.generation ||
    vm.state !== "creating" ||
    vm.operation !== "create" ||
    vm.releasedAt != null ||
    vm.runnerId !== null ||
    (vm.deadlineAt ?? 0) <= input.now
  )
    return false;
  const { runnerEnrollment: enrollment } = q.t;
  const receipt = yield* q.one(
    q.orm
      .select({ id: enrollment.id })
      .from(enrollment)
      .where(
        and(
          eq(enrollment.id, input.issuanceId),
          eq(enrollment.issueVmId, vm.id),
          eq(enrollment.issueVmGeneration, vm.generation),
          eq(enrollment.workspaceId, vm.workspaceId),
          eq(enrollment.userId, vm.memberUserId),
          isNull(enrollment.usedAt),
          gt(enrollment.expiresAt, input.now),
        ),
      ),
  );
  if (receipt === undefined || receipt === null) return false;
  const current = yield* issueVmProviderIdSteps(q, vm.id);
  if (current !== null && current !== input.providerVmId) return false;
  yield* setIssueVmProviderIdSteps(q, {
    id: vm.id,
    providerVmId: input.providerVmId,
    now: input.now,
  });
  return true;
}

type RunnerEnrollment = {
  id: string;
  workspaceId: string;
  userId: string;
  name: string;
  expiresAt: number;
  adminRepositories: string | null;
  issueVmId: string | null;
  issueVmGeneration: number | null;
  kind: string;
  vmHostSettings: string | null;
};

/**
 * The unused, unexpired enrollment for `tokenHash` whose member is still active, or null.
 */
export function* findRunnerEnrollmentSteps(
  q: Q,
  tokenHash: string,
  now: number,
): Steps<RunnerEnrollment | null> {
  const { runnerEnrollment: enrollment, workspaceMember: member } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        id: enrollment.id,
        workspaceId: enrollment.workspaceId,
        userId: enrollment.userId,
        name: enrollment.name,
        expiresAt: enrollment.expiresAt,
        adminRepositories: jsonText(enrollment.adminRepositories),
        issueVmId: enrollment.issueVmId,
        issueVmGeneration: enrollment.issueVmGeneration,
        kind: enrollment.kind,
        vmHostSettings: jsonText(enrollment.vmHostSettings),
      })
      .from(enrollment)
      .innerJoin(
        member,
        and(eq(member.workspaceId, enrollment.workspaceId), eq(member.userId, enrollment.userId)),
      )
      .where(
        and(
          eq(enrollment.tokenHash, tokenHash),
          isNull(enrollment.usedAt),
          isNull(enrollment.runnerId),
          gt(enrollment.expiresAt, now),
          workspaceMemberUsableWhere(member),
        ),
      ),
  );
  return row ?? null;
}

type RunnerEnrollInput = {
  tokenHash: string;
  runnerId: string;
  name: string;
  certificate: StoredRunnerCertificate;
  now: number;
};

/**
 * Use an enrollment: create the runner owned by the enrollment's member, store its certificate,
 * mark the token used and audit `runner.paired` with that member as actor. Throws, writing
 * nothing, when the token is used, expired or its member may no longer own a runner.
 */
export async function enrollRunner(store: Db, input: RunnerEnrollInput): Promise<RunnerEnrollment> {
  return store.transaction((q) => enrollRunnerSteps(q, input));
}

export function* enrollRunnerSteps(q: Q, input: RunnerEnrollInput): Steps<RunnerEnrollment> {
  const { runner, runnerEnrollment, runnerRepositories } = q.t;
  const enrollment = yield* findRunnerEnrollmentSteps(q, input.tokenHash, input.now);
  if (!enrollment) throw new Error("Runner enrollment is invalid or expired.");
  const issueVm =
    enrollment.issueVmId === null
      ? null
      : enrollment.issueVmGeneration !== null
        ? yield* lockIssueVmSteps(q, enrollment.issueVmId)
        : yield* issueVmByIdSteps(q, enrollment.issueVmId);
  if (
    enrollment.issueVmGeneration !== null &&
    (issueVm?.generation !== enrollment.issueVmGeneration ||
      issueVm.state !== "creating" ||
      issueVm.operation !== "create" ||
      (issueVm.deadlineAt ?? 0) <= input.now ||
      issueVm.releasedAt != null ||
      (yield* issueVmProviderIdSteps(q, issueVm.id)) === null ||
      issueVm.runnerId !== null ||
      issueVm.workspaceId !== enrollment.workspaceId ||
      issueVm.memberUserId !== enrollment.userId ||
      input.name !== enrollment.name)
  )
    throw new Error("Runner enrollment is no longer valid for this VM create operation.");
  const liveIssueVm =
    issueVm !== null &&
    issueVm.workspaceId === enrollment.workspaceId &&
    issueVm.memberUserId === enrollment.userId &&
    issueVm.deletedAt === null &&
    !["deleted", "failed", "deleting"].includes(issueVm.state);
  const { memberVm, memberVmEnrollment } = q.t;
  const liveMemberVm = yield* q.one(
    q.orm
      .select({ id: memberVm.id })
      .from(memberVmEnrollment)
      .innerJoin(memberVm, eq(memberVm.id, memberVmEnrollment.memberVmId))
      .where(
        and(
          eq(memberVmEnrollment.tokenHash, input.tokenHash),
          eq(memberVm.workspaceId, enrollment.workspaceId),
          eq(memberVm.userId, enrollment.userId),
          isNull(memberVm.failure),
          isNull(memberVm.deleteStep),
          isNull(memberVm.deleteAt),
        ),
      )
      .for("update", { of: memberVm }),
  );
  yield* q.exec(
    q.orm.insert(runner).values({
      id: input.runnerId,
      workspaceId: enrollment.workspaceId,
      ownerUserId: enrollment.userId,
      name: input.name,
      status: liveIssueVm || liveMemberVm ? "active" : "paused",
      isolation: liveIssueVm ? "issue_vm" : "none",
      createdAt: input.now,
    }),
  );
  if (enrollment.adminRepositories !== null)
    yield* q.exec(
      q.orm.insert(runnerRepositories).values({
        runnerId: input.runnerId,
        repositories: null,
        reportedAt: 0,
        adminRepositories: jsonFromText(enrollment.adminRepositories),
      }),
    );
  yield* insertCertificateSteps(q, input.runnerId, input.certificate);
  yield* enqueueRunnerSetupChecksSteps(q, input.now, { runnerId: input.runnerId });
  const used = yield* q.all(
    q.orm
      .update(runnerEnrollment)
      .set({ usedAt: input.now, runnerId: input.runnerId })
      .where(and(eq(runnerEnrollment.id, enrollment.id), isNull(runnerEnrollment.usedAt)))
      .returning({ id: runnerEnrollment.id }),
  );
  if (used.length !== 1) throw new Error("Runner enrollment is invalid or expired.");
  if (enrollment.issueVmId !== null) {
    const attached = yield* setIssueVmRunnerSteps(q, {
      id: enrollment.issueVmId,
      runnerId: input.runnerId,
      ...(enrollment.issueVmGeneration === null
        ? {}
        : { generation: enrollment.issueVmGeneration }),
    });
    if (enrollment.issueVmGeneration !== null && !attached)
      throw new Error("Runner enrollment is no longer valid for this VM create operation.");
  }
  if (liveIssueVm || liveMemberVm)
    yield* bindSignedInAccountsToRunnerSteps(q, input.runnerId, input.now);
  if (enrollment.kind === "vm_host")
    yield* q.exec(
      q.orm.insert(q.t.vmHost).values({
        ...(enrollment.vmHostSettings === null
          ? {}
          : (JSON.parse(enrollment.vmHostSettings) as VmHostSettings)),
        runnerId: input.runnerId,
        updatedAt: input.now,
        updatedBy: enrollment.userId,
      }),
    );
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: enrollment.workspaceId,
    userId: enrollment.userId,
    action: "runner.paired",
    subject: input.runnerId,
    now: input.now,
  });
  return enrollment;
}

/** The latest certificate is the last one written; Postgres has no rowid, so the newest by validity. */
export function* isCurrentRunnerCertificateSteps(q: Q, fingerprint: string): Steps<boolean> {
  const { runnerCertificate: certificate } = q.t;
  const latest = aliasedTable(certificate, "latest");
  const latestFingerprint = q.orm
    .select({ fingerprint: latest.fingerprint })
    .from(latest)
    .where(eq(latest.runnerId, certificate.runnerId))
    .orderBy(...[desc(latest.notBefore), desc(latest.fingerprint)])
    .limit(1);
  const row = yield* q.one(
    q.orm
      .select({ fingerprint: certificate.fingerprint })
      .from(certificate)
      .where(
        and(
          eq(certificate.fingerprint, fingerprint),
          sql`${certificate.fingerprint}=${latestFingerprint}`,
        ),
      ),
  );
  return row !== undefined;
}

type RunnerCertificateRenewal = {
  previousFingerprint: string;
  certificate: StoredRunnerCertificate;
  now: number;
};

export function* renewRunnerCertificateSteps(
  q: Q,
  input: RunnerCertificateRenewal,
): Steps<RunnerRecord> {
  const { runnerCertificate } = q.t;
  const owner = yield* runnerForCertificateSteps(q, input.previousFingerprint, input.now);
  if (!owner) throw new Error("Runner identity is revoked or expired.");
  if (!(yield* isCurrentRunnerCertificateSteps(q, input.previousFingerprint)))
    throw new Error("Runner certificate has been superseded.");
  const least = sql`LEAST`;
  yield* q.exec(
    q.orm
      .update(runnerCertificate)
      .set({
        acceptedUntil: sql`${least}(${runnerCertificate.acceptedUntil},${input.now + 5 * 60_000})`,
      })
      .where(eq(runnerCertificate.fingerprint, input.previousFingerprint)),
  );
  yield* insertCertificateSteps(q, owner.id, input.certificate);
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: owner.workspaceId,
    userId: owner.ownerUserId,
    action: "runner.certificate.renewed",
    subject: owner.id,
    now: input.now,
  });
  return owner;
}

type RunnerStatusUpdate = {
  runnerId: string;
  workspaceId: string;
  userId: string | null;
  status: RunnerRecord["status"];
  now: number;
};

export async function updateRunnerStatus(store: Db, input: RunnerStatusUpdate): Promise<string[]> {
  const fingerprints = await store.transaction((q) => updateRunnerStatusSteps(q, input));
  if (input.status === "active") emitJobReady(store);
  return fingerprints;
}

export function* updateRunnerStatusSteps(q: Q, input: RunnerStatusUpdate): Steps<string[]> {
  const { memberVm, runner, runnerCertificate } = q.t;
  const revoked = input.status === "revoked";
  const changed = yield* q.all(
    q.orm
      .update(runner)
      .set({
        status: input.status,
        revokedAt: revoked ? input.now : null,
        ...(revoked ? { fence: sql`${runner.fence}+1` } : {}),
      })
      .where(
        and(
          eq(runner.id, input.runnerId),
          eq(runner.workspaceId, input.workspaceId),
          isNull(runner.revokedAt),
        ),
      )
      .returning({ id: runner.id }),
  );
  if (changed.length !== 1) throw new Error("Runner is unavailable.");
  if (input.status === "active") {
    yield* bindSignedInAccountsToRunnerSteps(q, input.runnerId, input.now);
    yield* wakeRunnerSlotWaitsSteps(q, input.runnerId, input.now);
  }
  const certificates = yield* q.all(
    q.orm
      .select({ fingerprint: runnerCertificate.fingerprint })
      .from(runnerCertificate)
      .where(
        and(eq(runnerCertificate.runnerId, input.runnerId), isNull(runnerCertificate.revokedAt)),
      ),
  );
  if (revoked) {
    yield* q.exec(
      q.orm
        .update(runnerCertificate)
        .set({ revokedAt: input.now })
        .where(eq(runnerCertificate.runnerId, input.runnerId)),
    );
    yield* q.exec(
      q.orm
        .update(memberVm)
        .set({ runnerId: null, updatedAt: input.now })
        .where(eq(memberVm.runnerId, input.runnerId)),
    );
    yield* endRevokedRunnerAuthoritySteps(q, input.now);
  }
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.userId,
    action: `runner.${input.status}`,
    subject: input.runnerId,
    now: input.now,
  });
  return revoked ? certificates.map((row) => row.fingerprint) : [];
}

export function* drainingRunnerIdsSteps(q: Q): Steps<Set<string>> {
  const { runner } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: runner.id })
      .from(runner)
      .where(and(eq(runner.status, "draining"), isNull(runner.revokedAt))),
  );
  return new Set(rows.map((row) => row.id));
}

export function* drainRunnerOutOfMemorySteps(
  q: Q,
  input: { runnerId: string; runId: string; now: number },
): Steps<boolean> {
  const identity = yield* runnerIdentitySteps(q, input.runnerId);
  if (!identity || identity.status !== "active" || identity.revokedAt !== null) return false;
  const { occupied } = yield* runnerOccupancySteps(q, input.runnerId, input.now, input.runId);
  if (occupied === 0) return false;
  yield* updateRunnerStatusSteps(q, {
    runnerId: input.runnerId,
    workspaceId: identity.workspaceId,
    userId: null,
    status: "draining",
    now: input.now,
  });
  return true;
}

export function* reactivateIdleDrainedRunnerSteps(
  q: Q,
  runnerId: string,
  now: number,
): Steps<boolean> {
  const identity = yield* runnerIdentitySteps(q, runnerId);
  if (!identity || identity.status !== "draining" || identity.revokedAt !== null) return false;
  const { workspaceAccessAudit: audit } = q.t;
  const latest = yield* q.one(
    q.orm
      .select({ action: audit.action, userId: audit.userId })
      .from(audit)
      .where(
        and(
          eq(audit.subject, runnerId),
          inArray(audit.action, ["runner.active", "runner.draining", "runner.paused"]),
        ),
      )
      .orderBy(desc(audit.id))
      .limit(1),
  );
  if (latest?.action !== "runner.draining" || latest.userId !== null) return false;
  if ((yield* runnerOccupancySteps(q, runnerId, now)).occupied !== 0) return false;
  yield* updateRunnerStatusSteps(q, {
    runnerId,
    workspaceId: identity.workspaceId,
    userId: null,
    status: "active",
    now,
  });
  return true;
}

export function* runRunnerNameSteps(q: Q, runId: string) {
  const { runner, runnerWork } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ name: runner.name })
      .from(runnerWork)
      .innerJoin(runner, eq(runner.id, runnerWork.runnerId))
      .where(eq(runnerWork.runId, runId)),
  );
  return row?.name ?? null;
}

export function* runnerPausePeriodSteps(q: Q, runnerId: string) {
  const { workspaceAccessAudit: audit } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: max(audit.id) })
      .from(audit)
      .where(
        and(
          eq(audit.subject, runnerId),
          inArray(audit.action, ["runner.active", "runner.draining"]),
        ),
      ),
  );
  return row?.id ?? 0;
}

export function* runRunnerNamesSteps(q: Q, runIds: readonly string[]) {
  const { runner, runnerWork } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ runId: runnerWork.runId, name: runner.name })
      .from(runnerWork)
      .innerJoin(runner, eq(runner.id, runnerWork.runnerId))
      .where(inArray(runnerWork.runId, [...runIds])),
  );
  return new Map(rows.map((row) => [row.runId, row.name]));
}

export type RunnerAvailability = {
  id: string;
  name: string;
  status: RunnerRecord["status"];
  revoked: boolean;
  lastSeenAt: number | null;
};

/** The runner that holds a run's remote work, as last reported. */
export async function runRunnerAvailability(
  store: Db,
  runId: string,
): Promise<RunnerAvailability | null> {
  return store.run((q) => runRunnerAvailabilitySteps(q, runId));
}

export function* runRunnerAvailabilitySteps(q: Q, runId: string): Steps<RunnerAvailability | null> {
  const { runner, runnerWork } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        id: runner.id,
        name: runner.name,
        status: sql<RunnerRecord["status"]>`${runner.status}`,
        revokedAt: runner.revokedAt,
        lastSeenAt: runner.lastSeenAt,
      })
      .from(runnerWork)
      .innerJoin(runner, eq(runner.id, runnerWork.runnerId))
      .where(eq(runnerWork.runId, runId)),
  );
  if (!row) return null;
  const { revokedAt, ...availability } = row;
  return { ...availability, revoked: revokedAt !== null };
}

export async function storedRunnerName(store: Db, id: string): Promise<string | null> {
  return store.run((q) => storedRunnerNameSteps(q, id));
}

export function* storedRunnerNameSteps(q: Q, id: string) {
  const { runner } = q.t;
  const row = yield* q.one(
    q.orm.select({ name: runner.name }).from(runner).where(eq(runner.id, id)),
  );
  return row?.name ?? null;
}

export function* runnerHostVersionSteps(q: Q, runnerId: string) {
  const { runnerHostStatus } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ version: runnerHostStatus.runnerVersion })
      .from(runnerHostStatus)
      .where(eq(runnerHostStatus.runnerId, runnerId)),
  );
  return row?.version ?? null;
}

export function* runnerUpgradingToSteps(q: Q, runnerId: string) {
  const { runnerHostStatus } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ upgradingTo: runnerHostStatus.upgradingTo })
      .from(runnerHostStatus)
      .where(eq(runnerHostStatus.runnerId, runnerId)),
  );
  return row?.upgradingTo ?? null;
}

export function* runnerFilesystemsSteps(q: Q, runnerId: string) {
  const { runnerHostStatus } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ filesystems: runnerHostStatus.filesystems })
      .from(runnerHostStatus)
      .where(eq(runnerHostStatus.runnerId, runnerId)),
  );
  return row?.filesystems ? (JSON.parse(row.filesystems) as RunnerFilesystem[]) : [];
}

export function* activeRunnerFilesystemsSteps(q: Q, workspaceId?: string) {
  const { runner, runnerHostStatus } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        name: runner.name,
        filesystems: runnerHostStatus.filesystems,
        reportedAt: runnerHostStatus.reportedAt,
      })
      .from(runnerHostStatus)
      .innerJoin(runner, eq(runner.id, runnerHostStatus.runnerId))
      .where(
        and(
          eq(runner.status, "active"),
          isNull(runner.revokedAt),
          workspaceId === undefined ? undefined : eq(runner.workspaceId, workspaceId),
        ),
      ),
  );
  return rows.map(({ filesystems, ...row }) => ({
    ...row,
    filesystems: filesystems ? (JSON.parse(filesystems) as RunnerFilesystem[]) : [],
  }));
}

export function* runnerCpuPercentSteps(q: Q, runnerId: string, since: number) {
  const { runner, runnerHostStatus } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        cpuPercent: runnerHostStatus.cpuPercent,
        reportedAt: runnerHostStatus.reportedAt,
        lastSeenAt: runner.lastSeenAt,
      })
      .from(runnerHostStatus)
      .innerJoin(runner, eq(runner.id, runnerHostStatus.runnerId))
      .where(eq(runnerHostStatus.runnerId, runnerId)),
  );
  if (!row || Math.max(row.reportedAt, row.lastSeenAt ?? 0) < since) return null;
  return row.cpuPercent;
}

export function* runnerTargetForRestoreSteps(q: Q, runnerId: string) {
  const { runner, runnerHostStatus } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ ownerUserId: runner.ownerUserId, version: runnerHostStatus.runnerVersion })
      .from(runner)
      .leftJoin(runnerHostStatus, eq(runnerHostStatus.runnerId, runner.id))
      .where(eq(runner.id, runnerId)),
  );
  return row ?? null;
}

export function* runnerStandingSteps(q: Q, runnerId: string) {
  const { runner } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        status: runner.status,
        revokedAt: runner.revokedAt,
        lastSeenAt: runner.lastSeenAt,
      })
      .from(runner)
      .where(eq(runner.id, runnerId)),
  );
  return row ?? null;
}

export function* runnerOwnerSteps(q: Q, runnerId: string) {
  const { runner } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ workspaceId: runner.workspaceId, userId: runner.ownerUserId })
      .from(runner)
      .where(eq(runner.id, runnerId)),
  );
  return row ?? null;
}

export function* workspaceRunnerHostSteps(q: Q, runnerId: string, workspaceId: string) {
  const { runner } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ ownerId: runner.ownerUserId, revokedAt: runner.revokedAt })
      .from(runner)
      .where(and(eq(runner.id, runnerId), eq(runner.workspaceId, workspaceId))),
  );
  return row ?? null;
}

export function* recentRunnersSteps(q: Q, seenAfter: number) {
  const { runner } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: runner.id, workspaceId: runner.workspaceId })
      .from(runner)
      .where(
        and(
          eq(runner.status, "active"),
          isNull(runner.revokedAt),
          gt(runner.lastSeenAt, seenAfter),
        ),
      )
      .orderBy(desc(runner.lastSeenAt), runner.id),
  );
}

export type UsableRunner = {
  workspaceId: string;
  userId: string;
  fence: number;
  status: string;
};

/** The runner, unless it is revoked or its owner can no longer use the workspace. */
export function* usableRunnerSteps(q: Q, runnerId: string): Steps<UsableRunner | null> {
  const { runner, workspaceMember: member } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        workspaceId: runner.workspaceId,
        userId: runner.ownerUserId,
        fence: runner.fence,
        status: runner.status,
      })
      .from(runner)
      .innerJoin(
        member,
        and(eq(member.workspaceId, runner.workspaceId), eq(member.userId, runner.ownerUserId)),
      )
      .where(
        and(
          eq(runner.id, runnerId),
          isNull(runner.revokedAt),
          ne(runner.status, "revoked"),
          workspaceMemberUsableWhere(member),
        ),
      ),
  );
  return row ?? null;
}

export type RunnerIdentity = {
  workspaceId: string;
  ownerId: string;
  status: string;
  fence: number;
  revokedAt: number | null;
  lastSeenAt: number | null;
};

/** The runner's workspace, owner, standing and fence. */
export function* runnerIdentitySteps(q: Q, runnerId: string): Steps<RunnerIdentity | null> {
  const { runner } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        workspaceId: runner.workspaceId,
        ownerId: runner.ownerUserId,
        status: runner.status,
        fence: runner.fence,
        revokedAt: runner.revokedAt,
        lastSeenAt: runner.lastSeenAt,
      })
      .from(runner)
      .where(eq(runner.id, runnerId)),
  );
  return row ?? null;
}

/** The newest usage row first when `ended_at` or `started_at` ties. */
const usageNewest = (q: Q) => desc(q.t.runnerExecutionUsage.commandId);

/** What placement admitted a runner against: its identity, policy, capacity and owner's standing. */
export function* runnerPlacementPolicySteps(q: Q, runnerId: string, agent?: string) {
  const { runner, runnerAgentPolicy, runnerCapacity, workspaceMember, workspaceUserTeam } = q.t;
  const identity = yield* q.one(
    q.orm
      .select({
        id: runner.id,
        workspaceId: runner.workspaceId,
        ownerUserId: runner.ownerUserId,
        status: runner.status,
        fence: runner.fence,
        revokedAt: runner.revokedAt,
        isolation: runner.isolation,
      })
      .from(runner)
      .where(eq(runner.id, runnerId)),
  );
  const capacity = yield* q.one(
    q.orm
      .select({
        capacity: runnerCapacity.capacity,
        ceiling: runnerCapacity.ceiling,
        desired: runnerCapacity.desired,
      })
      .from(runnerCapacity)
      .where(eq(runnerCapacity.runnerId, runnerId)),
  );
  const {
    lastUsedAt: _lastUsedAt,
    virtualFinish: _virtualFinish,
    ...authority
  } = getTableColumns(runnerAgentPolicy);
  const agentPolicy = agent
    ? yield* q.one(
        q.orm
          .select(authority)
          .from(runnerAgentPolicy)
          .where(and(eq(runnerAgentPolicy.runnerId, runnerId), eq(runnerAgentPolicy.agent, agent))),
      )
    : null;
  const membership = yield* q.one(
    q.orm
      .select(getTableColumns(workspaceMember))
      .from(workspaceMember)
      .innerJoin(
        runner,
        and(
          eq(runner.workspaceId, workspaceMember.workspaceId),
          eq(runner.ownerUserId, workspaceMember.userId),
        ),
      )
      .where(eq(runner.id, runnerId)),
  );
  const teams = yield* q.all(
    q.orm
      .select(getTableColumns(workspaceUserTeam))
      .from(workspaceUserTeam)
      .innerJoin(
        runner,
        and(
          eq(runner.workspaceId, workspaceUserTeam.workspaceId),
          eq(runner.ownerUserId, workspaceUserTeam.userId),
        ),
      )
      .where(eq(runner.id, runnerId))
      .orderBy(asc(workspaceUserTeam.teamId)),
  );
  return {
    runner: identity ?? null,
    capacity: capacity ?? null,
    agent: agentPolicy ?? null,
    membership: membership ?? null,
    teams,
  };
}

/** Start and end of each execution on a runner that ended in `(from, to]`. */
export function* runnerExecutionHistorySteps(q: Q, runnerId: string, from: number, to: number) {
  const { runnerExecutionUsage: u } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ startedAt: u.startedAt, endedAt: u.endedAt })
      .from(u)
      .where(and(eq(u.runnerId, runnerId), gt(u.endedAt, from), lte(u.endedAt, to))),
  );
  return rows.map((row) => ({ startedAt: row.startedAt, endedAt: row.endedAt as number }));
}

export function* recentReviewerExecutionSteps(q: Q, itemId: string, since: number) {
  const { runnerExecutionUsage: u } = q.t;
  return yield* q.one(
    q.orm
      .select({
        agent: u.agent,
        model: sql<string | null>`coalesce(${u.resolvedModel}, ${u.model})`,
      })
      .from(u)
      .where(and(eq(u.itemId, itemId), eq(u.role, "reviewer"), gte(u.startedAt, since)))
      .orderBy(desc(u.startedAt), usageNewest(q))
      .limit(1),
  );
}

/** The runner and resolved model of an item's latest successful implementer turn. */
export function* lastSuccessfulImplementationSteps(q: Q, itemId: string) {
  const { runnerExecutionUsage: u } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ runnerId: u.runnerId, model: u.resolvedModel })
      .from(u)
      .where(
        and(
          eq(u.itemId, itemId),
          eq(u.role, "implementer"),
          eq(u.purpose, "work"),
          eq(u.outcome, "success"),
        ),
      )
      .orderBy(desc(u.endedAt), usageNewest(q))
      .limit(1),
  );
  return row ?? null;
}

export function* runnerAgentQuotaSteps(q: Q, runnerId: string, agent: string) {
  const { runnerAgentPolicy: p } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ cooldownUntil: p.cooldownUntil, quotaState: p.quotaState })
      .from(p)
      .where(and(eq(p.runnerId, runnerId), eq(p.agent, agent))),
  );
  return row ?? null;
}

export function* ensureRunnerAgentPolicySteps(q: Q, input: { runnerId: string; agent: string }) {
  yield* q.exec(
    q.orm
      .insert(q.t.runnerAgentPolicy)
      .values({ runnerId: input.runnerId, agent: input.agent })
      .onConflictDoNothing(),
  );
}

/** Charge one placement to a runner's agent, creating its policy row on first use. */
export function* chargeRunnerAgentSteps(
  q: Q,
  input: { runnerId: string; agent: string; at: number },
) {
  const { runnerAgentPolicy: p } = q.t;
  yield* ensureRunnerAgentPolicySteps(q, input);
  yield* q.exec(
    q.orm
      .update(p)
      .set({
        virtualFinish: sql`${p.virtualFinish}+CASE WHEN ${p.quotaState}='low' THEN 5 ELSE 1 END`,
        lastUsedAt: input.at,
      })
      .where(and(eq(p.runnerId, input.runnerId), eq(p.agent, input.agent))),
  );
}

export type RunnerExecutionStart = {
  commandId: string;
  runnerId: string;
  ownerUserId: string;
  itemId: string | null;
  runId: string | null;
  agent: string | null;
  model: string | null;
  role: string;
  purpose: string;
  startedAt: number;
  placementReason: string | null;
};

export function* insertRunnerExecutionUsageSteps(q: Q, input: RunnerExecutionStart) {
  yield* q.exec(q.orm.insert(q.t.runnerExecutionUsage).values(input));
}

/** The usage receipt a finished command settles, or null when it is not this runner's. */
export function* runnerExecutionReceiptSteps(q: Q, commandId: string, runnerId: string) {
  const { runnerExecutionUsage: u } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        ownerId: u.ownerUserId,
        purpose: u.purpose,
        agent: u.agent,
        itemId: u.itemId,
        role: u.role,
        startedAt: u.startedAt,
        endedAt: u.endedAt,
        outcome: u.outcome,
        resetsAt: u.resetsAt,
      })
      .from(u)
      .where(and(eq(u.commandId, commandId), eq(u.runnerId, runnerId))),
  );
  return row ?? null;
}

export type RunnerExecutionFinish = {
  commandId: string;
  endedAt: number;
  outcome: string;
  resolvedModel: string | null;
  outputBytes: number;
  resetsAt: number | null;
};

export function* finishRunnerExecutionUsageSteps(q: Q, input: RunnerExecutionFinish) {
  const { runnerExecutionUsage: u } = q.t;
  const { commandId, ...finished } = input;
  yield* q.exec(q.orm.update(u).set(finished).where(eq(u.commandId, commandId)));
}

export type RunnerAgentSettlement = {
  runnerId: string;
  agent: string;
  quota: { state: string; resetsAt: number | null; cooldownUntil: number } | null;
  /** A successful non-preparation turn clears a recorded quota limit. */
  clearQuota: boolean;
  model: string | null;
};

/** Apply what a finished turn showed about the runner's agent; anything it did not show stays. */
export function* settleRunnerAgentSteps(q: Q, input: RunnerAgentSettlement) {
  const { runnerAgentPolicy: p } = q.t;
  const { quota, clearQuota, model } = input;
  yield* q.exec(
    q.orm
      .update(p)
      .set({
        quotaState: quota ? quota.state : clearQuota ? "ok" : p.quotaState,
        resetsAt: quota ? quota.resetsAt : clearQuota ? null : p.resetsAt,
        cooldownUntil: quota ? quota.cooldownUntil : clearQuota ? 0 : p.cooldownUntil,
        resolvedModel: model ?? p.resolvedModel,
      })
      .where(and(eq(p.runnerId, input.runnerId), eq(p.agent, input.agent))),
  );
}

export function* setRunnerAgentCooldownSteps(
  q: Q,
  runnerId: string,
  agent: string,
  cooldownUntil: number,
) {
  const { runnerAgentPolicy: p } = q.t;
  yield* q.exec(
    q.orm
      .update(p)
      .set({ cooldownUntil })
      .where(and(eq(p.runnerId, runnerId), eq(p.agent, agent))),
  );
}

/** The people who own a runner in this workspace that is not revoked. */
export function* activeRunnerOwnersSteps(q: Q, workspaceId: string): Steps<string[]> {
  const { runner } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ userId: runner.ownerUserId })
      .from(runner)
      .where(
        and(
          eq(runner.workspaceId, workspaceId),
          isNull(runner.revokedAt),
          ne(runner.status, "revoked"),
        ),
      ),
  );
  return rows.map((row) => row.userId);
}

type AvailableRunnerIdentity = {
  workspaceId: string;
  userId: string;
  fence: number;
  status: string;
};

/** The runner, unless it is revoked or its owner can no longer use the workspace. */
export function* availableRunnerIdentitySteps(
  q: Q,
  runnerId: string,
  lock = false,
): Steps<AvailableRunnerIdentity | null> {
  const { runner: r, workspaceMember: m } = q.t;
  const query = q.orm
    .select({
      workspaceId: r.workspaceId,
      userId: r.ownerUserId,
      fence: r.fence,
      status: r.status,
    })
    .from(r)
    .innerJoin(m, and(eq(m.workspaceId, r.workspaceId), eq(m.userId, r.ownerUserId)))
    .where(
      and(
        eq(r.id, runnerId),
        isNull(r.revokedAt),
        ne(r.status, "revoked"),
        workspaceMemberUsableWhere(m),
      ),
    );
  const row = yield* q.one(lock ? query.for("update", { of: r }) : query);
  return row ?? null;
}

export function* noteRunnerSeenSteps(q: Q, runnerId: string, at: number): Steps<void> {
  const { runner: r } = q.t;
  const before = yield* q.one(
    q.orm.select({ lastSeenAt: r.lastSeenAt }).from(r).where(eq(r.id, runnerId)),
  );
  yield* q.exec(q.orm.update(r).set({ lastSeenAt: at }).where(eq(r.id, runnerId)));
  if (before && (before.lastSeenAt === null || at - before.lastSeenAt >= 60_000))
    yield* enqueueRunnerSetupChecksSteps(q, at, { runnerId });
}

export function* noteRunnerLiveReportSteps(q: Q, runnerId: string, at: number): Steps<void> {
  const { runner: r } = q.t;
  yield* q.exec(q.orm.update(r).set({ liveReportedAt: at }).where(eq(r.id, runnerId)));
}

/** Keeps the moment termination reports began; later reports leave it. */
export function* noteRunnerTerminationsSteps(q: Q, runnerId: string, at: number): Steps<void> {
  const { runner: r } = q.t;
  yield* q.exec(
    q.orm
      .update(r)
      .set({ terminationsSince: sql`COALESCE(${r.terminationsSince},${at})` })
      .where(eq(r.id, runnerId)),
  );
}

export function* runnerNameAndOwnerSteps(q: Q, id: string) {
  const { runner: r, workspaceUser: u } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ name: r.name, ownerName: u.name })
      .from(r)
      .leftJoin(u, eq(u.id, r.ownerUserId))
      .where(eq(r.id, id)),
  );
  return row ?? null;
}

export function* runnerAgentReadinessSteps(q: Q, agent: string) {
  const { runner: r } = q.t;
  return yield* q.all(
    q.orm
      .select({
        name: r.name,
        ready: sql<boolean>`${boundAgentAccountWhere(q, r.id, agent)}`.mapWith(Boolean),
      })
      .from(r)
      .where(and(eq(r.status, "active"), isNull(r.revokedAt)))
      .orderBy(r.name),
  );
}

export function* activeAgentRunnersSteps(q: Q) {
  const { runner: r, runnerAgentPolicy: p } = q.t;
  return yield* q.all(
    q.orm
      .select({ runnerId: r.id, name: r.name, agent: p.agent })
      .from(r)
      .innerJoin(p, eq(p.runnerId, r.id))
      .where(
        and(eq(r.status, "active"), isNull(r.revokedAt), boundAgentAccountWhere(q, r.id, p.agent)),
      )
      .orderBy(r.name, p.agent),
  );
}

export function* verifyingItemsSteps(q: Q) {
  const { workItem: w } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: w.id, identifier: itemKeySql(w) })
      .from(w)
      .where(eq(w.state, "verifying"))
      .orderBy(w.linearIdentifier),
  );
}

export function* enabledRunnerIdsSteps(q: Q) {
  const { runner: r } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: r.id })
      .from(r)
      .where(and(eq(r.status, "active"), isNull(r.revokedAt))),
  );
}
