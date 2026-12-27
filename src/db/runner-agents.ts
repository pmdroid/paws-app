import { legacyAgent } from "../runner-protocol";
import { agentIdProblem, requireAgentId } from "./agent-id";
import { and, eq, exists, inArray, ne, isNull, sql } from "drizzle-orm";
import { type ApprovedAgentPackage, type Q, type Db, type Steps } from "./db";
import { workspaceAgent } from "./workspace-agents";
import { auditWorkspaceAccessSteps } from "./workspace";
import { agentCatalogSummarySteps, readAgentVersionSteps } from "./agent-versions";

/* Invariant: "previous" is the copy that ships with the runner, kept beside the "current" program of an installed package. */
type ReportedStatus = "current" | "previous" | "installing" | "waiting" | "failed";

type RunnerAgentReport = {
  agent: string;
  version: string;
  status: ReportedStatus;
  target?: string;
  sessions?: number;
  error?: string;
};

export type CatalogPackage = { name: string; version: string; integrity: string };

type CatalogPackages = (
  q: Q,
  agent: string,
  nativeVersion: string | null,
) => Steps<CatalogPackage[]>;

type RunnerAgentTargetRow = {
  id: string;
  agent: string;
  version: string;
  integrity: string;
  nativeVersion: string | null;
  /* Invariant: The native and platform packages the runner must install with exactly these
   * integrities.
   */
  packages: CatalogPackage[];
};

export type RunnerAgentView = {
  agent: string;
  current: string | null;
  pending: {
    version: string;
    status: "requested" | "installing" | "waiting" | "failed";
    sessions: number | null;
    error: string | null;
    requestedAt: number;
    /* Why: Work waits for a plugin's program or uses the runner's own copy, while it goes on during any other update. */
    plugin?: true;
  } | null;
  reportedAt: number | null;
};

export class RunnerAgentUpdateError extends Error {}

const NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  opencode: "OpenCode",
};
const name = (agent: string) => NAMES[agent] ?? agent;
export const runnerAgentName = name;

export function* recordRunnerAgentsSteps(
  q: Q,
  runnerId: string,
  agents: readonly RunnerAgentReport[],
  reportedAt: number,
) {
  const { runnerAgent, runnerAgentTarget } = q.t;
  for (const row of agents) requireAgentId(q, row.agent);
  const key = (agent: string, status: string) => JSON.stringify([agent, status]);
  const stored = new Map(
    (yield* q.all(
      q.orm
        .select({
          agent: runnerAgent.agent,
          status: runnerAgent.status,
          version: runnerAgent.version,
          error: runnerAgent.error,
          sessions: runnerAgent.sessions,
          targetId: runnerAgent.targetId,
        })
        .from(runnerAgent)
        .where(eq(runnerAgent.runnerId, runnerId)),
    )).map((row) => [key(row.agent, row.status), row]),
  );
  const reported = new Map<string, NonNullable<ReturnType<typeof stored.get>>>();
  for (const agent of agents) {
    const id = key(agent.agent, agent.status);
    if (!reported.has(id))
      reported.set(id, {
        agent: agent.agent,
        status: agent.status,
        version: agent.version,
        error: agent.status === "failed" ? (agent.error ?? null) : null,
        sessions: agent.status === "waiting" ? (agent.sessions ?? null) : null,
        targetId: agent.target ?? null,
      });
  }
  for (const [id, row] of stored)
    if (!reported.has(id))
      yield* q.exec(
        q.orm
          .delete(runnerAgent)
          .where(
            and(
              eq(runnerAgent.runnerId, runnerId),
              eq(runnerAgent.agent, row.agent),
              eq(runnerAgent.status, row.status),
            ),
          ),
      );
  for (const [id, values] of reported) {
    const before = stored.get(id);
    if (!before)
      yield* q.exec(q.orm.insert(runnerAgent).values({ runnerId, ...values, reportedAt }));
    else if (!Bun.deepEquals(before, values))
      yield* q.exec(
        q.orm
          .update(runnerAgent)
          .set({ ...values, reportedAt })
          .where(
            and(
              eq(runnerAgent.runnerId, runnerId),
              eq(runnerAgent.agent, values.agent),
              eq(runnerAgent.status, values.status),
            ),
          ),
      );
  }
  yield* q.exec(
    q.orm.delete(runnerAgentTarget).where(
      and(
        eq(runnerAgentTarget.runnerId, runnerId),
        exists(
          q.orm
            .select({ one: sql`1` })
            .from(runnerAgent)
            .where(
              and(
                eq(runnerAgent.runnerId, runnerAgentTarget.runnerId),
                eq(runnerAgent.agent, runnerAgentTarget.agent),
                eq(runnerAgent.status, "current"),
                eq(runnerAgent.version, runnerAgentTarget.version),
              ),
            ),
        ),
      ),
    ),
  );
}

const AGENT_PACKAGE_INSTALL_MS = 15 * 60_000;

export function* storedRunnerAgentReportsSteps(q: Q, runnerId: string) {
  const { runnerAgent: a } = q.t;
  const rows = yield* q.all(q.orm.select().from(a).where(eq(a.runnerId, runnerId)));
  // Why: A plugin agent can be gone since its last report.
  const known = rows.filter((row) => agentIdProblem(q, row.agent, "report") === null);
  return known.map(({ agent, version, status, error, sessions, targetId }) => ({
    ...{ agent, version, status: status as ReportedStatus },
    ...(error !== null && { error }),
    ...(sessions !== null && { sessions }),
    ...(targetId !== null && { target: targetId }),
  }));
}

/* Invariant: What Paws records for each package that this runner reports as neither installed nor
 * failed. The "installing" row keeps the time of the first heartbeat that lacked the outcome, also
 * across a restart. After the limit the package
 * counts as failed, so work uses the runner's own copy. A later success replaces both rows.
 */
export function* awaitedAgentPackagesSteps(
  q: Q,
  runnerId: string,
  workspaceId: string,
  reports: readonly RunnerAgentReport[],
  at: number,
) {
  const { runnerAgent: a } = q.t;
  const rows: RunnerAgentReport[] = [];
  for (const { packageTarget } of q.workspaceAgents?.(workspaceId) ?? []) {
    if (!packageTarget) continue;
    const { id: target, agent, version } = packageTarget;
    if (reports.some((r) => r.target === target && ["current", "failed"].includes(r.status)))
      continue;
    const installing = { agent, version, target, status: "installing" as const };
    rows.push(installing);
    const own = and(eq(a.runnerId, runnerId), eq(a.agent, agent), eq(a.targetId, target));
    const stored = yield* q.all(
      q.orm.select({ status: a.status, at: a.reportedAt }).from(a).where(own),
    );
    const since = stored.find((row) => row.status === "installing")?.at;
    if (since === undefined) continue;
    const late = stored.some((row) => row.status === "failed");
    if (late || at - since >= AGENT_PACKAGE_INSTALL_MS)
      rows.push({
        ...installing,
        status: "failed",
        error: "The runner didn't finish the install within 15 minutes.",
      });
  }
  return rows;
}

/* Why: An installed package brings its own program version, so the runner gets no catalog version of that agent. */
export function agentPackage(q: Q, workspaceId: string, agent: string) {
  return q.workspaceAgents?.(workspaceId).find((a) => a.id === agent)?.packageTarget;
}

type TargetRecord = RunnerAgentTargetRow & { requestedAt: number };

function* targets(q: Q, runnerId: string) {
  const { runner, runnerAgentTarget } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        workspaceId: runner.workspaceId,
        id: runnerAgentTarget.id,
        agent: runnerAgentTarget.agent,
        version: runnerAgentTarget.version,
        integrity: runnerAgentTarget.integrity,
        nativeVersion: runnerAgentTarget.nativeVersion,
        packages: runnerAgentTarget.packages,
        requestedAt: runnerAgentTarget.requestedAt,
      })
      .from(runnerAgentTarget)
      .innerJoin(runner, eq(runner.id, runnerAgentTarget.runnerId))
      .where(eq(runnerAgentTarget.runnerId, runnerId))
      .orderBy(runnerAgentTarget.agent),
  );
  return rows
    .filter((row) => !agentPackage(q, row.workspaceId, row.agent))
    .map(({ workspaceId: _, packages, ...row }): TargetRecord => ({
      ...row,
      packages: packages as CatalogPackage[],
    }));
}

/* Invariant: Why Paws no longer sends a target, or null. It must still be eligible in the catalog
 * with the integrity it was chosen with.
 */
function* blocked(q: Q, target: Pick<TargetRecord, "agent" | "version" | "integrity">) {
  const row = yield* readAgentVersionSteps(q, target.agent, target.version);
  if (!row || row.status !== "eligible" || row.integrity !== target.integrity)
    return `Paws no longer offers ${name(target.agent)} ${target.version}${row?.reason ? `: ${row.reason}` : "."}`;
  return null;
}

export function* runnerAgentTargetsSteps(q: Q, runnerId: string) {
  const allowed: RunnerAgentTargetRow[] = [];
  for (const target of yield* targets(q, runnerId)) {
    if ((yield* blocked(q, target)) !== null) continue;
    const { id, agent, version, integrity, nativeVersion, packages } = target;
    allowed.push({ id, agent, version, integrity, nativeVersion, packages });
  }
  return allowed;
}

export async function listRunnerAgents(store: Db, runnerId: string): Promise<RunnerAgentView[]> {
  return store.run((q) => listRunnerAgentsSteps(q, runnerId));
}

export function* listRunnerAgentsSteps(q: Q, runnerId: string) {
  const { runner, runnerAgent } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        agent: runnerAgent.agent,
        version: runnerAgent.version,
        workspaceId: runner.workspaceId,
        status: sql<ReportedStatus>`${runnerAgent.status}`,
        error: runnerAgent.error,
        sessions: runnerAgent.sessions,
        targetId: runnerAgent.targetId,
        reportedAt: runnerAgent.reportedAt,
      })
      .from(runnerAgent)
      .innerJoin(runner, eq(runner.id, runnerAgent.runnerId))
      .where(eq(runnerAgent.runnerId, runnerId)),
  );
  const views = new Map<string, RunnerAgentView>();
  const view = (agent: string) => {
    let entry = views.get(agent);
    if (!entry)
      views.set(agent, (entry = { agent, current: null, pending: null, reportedAt: null }));
    return entry;
  };
  for (const row of rows) {
    const entry = view(row.agent);
    entry.reportedAt = Math.max(entry.reportedAt ?? 0, row.reportedAt);
    if (row.status === "current") entry.current = row.version;
  }
  for (const target of yield* targets(q, runnerId)) {
    const reported = rows.find(
      (row) =>
        row.agent === target.agent &&
        row.targetId === target.id &&
        (row.status === "installing" || row.status === "waiting" || row.status === "failed"),
    );
    const refusal = yield* blocked(q, target);
    view(target.agent).pending = {
      version: target.version,
      status: refusal ? "failed" : ((reported?.status as "installing") ?? "requested"),
      sessions: !refusal && reported?.status === "waiting" ? reported.sessions : null,
      error: refusal ?? (reported?.status === "failed" ? reported.error : null),
      requestedAt: target.requestedAt,
    };
  }
  for (const row of rows) {
    const entry = view(row.agent);
    if (row.status !== "failed" && (row.status !== "installing" || entry.pending)) continue;
    if (row.targetId !== agentPackage(q, row.workspaceId, row.agent)?.id) continue;
    const { version, status, error, reportedAt: requestedAt } = row;
    entry.pending = { version, status, sessions: null, error, requestedAt, plugin: true };
  }
  return [...views.values()]
    .filter((entry) => legacyAgent(entry.agent) && entry.agent !== "grok")
    .sort((a, b) => a.agent.localeCompare(b.agent));
}

export const AUTO_AGENT_UPDATE_ACTOR = "paws:auto-update";

type Request = { workspaceId: string; userId: string; now: number; id: string };

function* activeRunner(q: Q, runnerId: string, workspaceId: string) {
  const { runner } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: runner.id })
      .from(runner)
      .where(
        and(
          eq(runner.id, runnerId),
          eq(runner.workspaceId, workspaceId),
          isNull(runner.revokedAt),
          ne(runner.status, "revoked"),
        ),
      ),
  );
  if (!row) throw new Error("Runner is unavailable.");
}

function* currentRunnerAgentSteps(q: Q, runnerId: string, agent: string) {
  const { runnerAgent: a } = q.t;
  return yield* q.one(
    q.orm
      .select({ version: a.version, targetId: a.targetId, reportedAt: a.reportedAt })
      .from(a)
      .where(and(eq(a.runnerId, runnerId), eq(a.agent, agent), eq(a.status, "current"))),
  );
}

export function* runnerAgentCurrentVersionSteps(
  q: Q,
  runnerId: string,
  agent: string,
  targetId?: string,
) {
  const row = yield* currentRunnerAgentSteps(q, runnerId, agent);
  return targetId && row?.targetId !== targetId ? null : (row?.version ?? null);
}

/* Invariant: "since" is when the runner first reported what it has now. A repeated report doesn't move it. */
export function* runnerAgentCurrentSinceSteps(q: Q, runnerId: string, agent: string) {
  const row = yield* currentRunnerAgentSteps(q, runnerId, agent);
  return { version: row?.version ?? null, since: row?.reportedAt ?? 0 };
}

export function* runnerAgentReportSteps(q: Q, runnerId: string, agent: string, targetId: string) {
  const { runnerAgent: a } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ status: a.status, version: a.version, error: a.error })
      .from(a)
      .where(and(eq(a.runnerId, runnerId), eq(a.agent, agent), eq(a.targetId, targetId))),
  );
  const by = (status: ReportedStatus) => rows.find((row) => row.status === status);
  return by("current") ?? by("failed") ?? rows[0] ?? null;
}

/* Why: The version of the copy that ships with the runner, also when a package of the same agent is installed. */
export function* runnerAgentBuiltinVersionSteps(q: Q, runnerId: string, agent: string) {
  const { runnerAgent } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ version: runnerAgent.version, status: runnerAgent.status })
      .from(runnerAgent)
      .where(
        and(
          eq(runnerAgent.runnerId, runnerId),
          eq(runnerAgent.agent, agent),
          inArray(runnerAgent.status, ["current", "previous"]),
        ),
      ),
  );
  return (rows.find((row) => row.status === "previous") ?? rows[0])?.version ?? null;
}

/* Why: "failed" is the runner's own report that it can't install the package, or that it reported nothing in time. */
export function* runnerAgentPackageStateSteps(
  q: Q,
  runnerId: string,
  { id, agent, version }: ApprovedAgentPackage,
): Steps<"ready" | "failed" | "waiting"> {
  if ((yield* runnerAgentCurrentVersionSteps(q, runnerId, agent, id)) === version) return "ready";
  const { runnerAgent } = q.t;
  const failed = yield* q.one(
    q.orm
      .select({ version: runnerAgent.version })
      .from(runnerAgent)
      .where(
        and(
          eq(runnerAgent.runnerId, runnerId),
          eq(runnerAgent.agent, agent),
          eq(runnerAgent.status, "failed"),
          eq(runnerAgent.targetId, id),
        ),
      ),
  );
  return failed ? "failed" : "waiting";
}

const ISSUE_VM_AGENT_RETRY_MS = 2 * 60_000;
const ISSUE_VM_AGENT_HOLD_MS = 30_000;

/* Invariant: The failed report of the agent that a new issue VM waits for, during the time Paws
 * leaves that agent out of its replies. The installer runs a request once and notices a missing
 * one only when it starts, so the agent stays out long enough for that. A VM past its creation is
 * never touched, because leaving an agent out also removes the version that is there.
 */
export function* heldIssueVmAgentSteps(q: Q, runnerId: string, at: number) {
  const { runnerAgent: a, issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ report: a, vm: v })
      .from(a)
      .innerJoin(v, and(eq(v.runnerId, a.runnerId), eq(v.state, "creating")))
      .where(and(eq(a.runnerId, runnerId), eq(a.status, "failed"))),
  );
  const row = rows.find(
    ({ report, vm }) =>
      report.agent === vm.spec?.probeAgent &&
      report.targetId === workspaceAgent(q, vm.workspaceId, report.agent)?.program?.id,
  )?.report;
  if (!row) return null;
  const age = (at - row.reportedAt) % (ISSUE_VM_AGENT_RETRY_MS + ISSUE_VM_AGENT_HOLD_MS);
  if (age < ISSUE_VM_AGENT_RETRY_MS) return null;
  const { agent, version, error, targetId } = row;
  return {
    agent,
    status: "failed" as const,
    version,
    ...(error !== null && { error }),
    ...(targetId !== null && { target: targetId }),
  };
}

const AGENT_UPDATE_STALL_MS = 2 * 60 * 60 * 1000;

type PendingRunnerAgentUpdate = {
  runnerId: string;
  runner: string;
  agent: string;
  id: string;
  version: string;
  stalled: boolean;
};

export function* pendingRunnerAgentUpdatesSteps(
  q: Q,
  at: number,
  only?: { runnerId: string; agent: string },
) {
  const { runner, runnerAgent, runnerAgentTarget } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        runnerId: runnerAgentTarget.runnerId,
        runner: runner.name,
        workspaceId: runner.workspaceId,
        agent: runnerAgentTarget.agent,
        id: runnerAgentTarget.id,
        version: runnerAgentTarget.version,
        integrity: runnerAgentTarget.integrity,
        requestedAt: runnerAgentTarget.requestedAt,
      })
      .from(runnerAgentTarget)
      .innerJoin(runner, eq(runner.id, runnerAgentTarget.runnerId))
      .where(
        and(
          only && eq(runnerAgentTarget.runnerId, only.runnerId),
          only && eq(runnerAgentTarget.agent, only.agent),
        ),
      )
      .orderBy(runnerAgentTarget.runnerId, runnerAgentTarget.agent),
  );
  const pending: PendingRunnerAgentUpdate[] = [];
  for (const row of rows) {
    if (agentPackage(q, row.workspaceId, row.agent)) continue;
    const current = yield* runnerAgentCurrentVersionSteps(q, row.runnerId, row.agent);
    if (current === null || Bun.semver.order(row.version, current) <= 0) continue;
    if ((yield* blocked(q, row)) !== null) continue;
    const reports = yield* q.all(
      q.orm
        .select({ status: runnerAgent.status })
        .from(runnerAgent)
        .where(
          and(
            eq(runnerAgent.runnerId, row.runnerId),
            eq(runnerAgent.agent, row.agent),
            eq(runnerAgent.targetId, row.id),
          ),
        ),
    );
    if (reports.some((report) => report.status === "failed")) continue;
    pending.push({
      runnerId: row.runnerId,
      runner: row.runner,
      agent: row.agent,
      id: row.id,
      version: row.version,
      stalled: reports.length === 0 && at - row.requestedAt >= AGENT_UPDATE_STALL_MS,
    });
  }
  return pending;
}

function* saveTarget(
  q: Q,
  runnerId: string,
  target: RunnerAgentTargetRow,
  request: Omit<Request, "id">,
) {
  if (!target.packages.length)
    throw new RunnerAgentUpdateError(
      `Paws has no checked native build for ${name(target.agent)} ${target.version}, so it cannot send this version.`,
    );
  const { runnerAgentTarget } = q.t;
  const automatic = request.userId === AUTO_AGENT_UPDATE_ACTOR;
  const values = {
    id: target.id,
    version: target.version,
    integrity: target.integrity,
    nativeVersion: target.nativeVersion,
    packages: target.packages,
    requestedBy: automatic ? null : request.userId,
    requestedAt: request.now,
  };
  yield* q.exec(
    q.orm
      .insert(runnerAgentTarget)
      .values({ runnerId, agent: target.agent, ...values })
      .onConflictDoUpdate({
        target: [runnerAgentTarget.runnerId, runnerAgentTarget.agent],
        set: values,
      }),
  );
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: request.workspaceId,
    userId: automatic ? null : request.userId,
    action: "runner.agent_update",
    subject: `${automatic ? `${request.userId} ` : ""}${runnerId}:${target.agent}@${target.version}`,
    now: request.now,
  });
}

type UpdateRequest = Request & {
  runnerId: string;
  agent: string;
  version: string;
  catalogPackages: CatalogPackages;
};

export function* requestRunnerAgentUpdateSteps(q: Q, input: UpdateRequest) {
  yield* activeRunner(q, input.runnerId, input.workspaceId);
  if (!legacyAgent(input.agent))
    throw new RunnerAgentUpdateError("Agent updates are only available for built-in agents.");
  if (input.agent === "grok") throw new RunnerAgentUpdateError("Grok is no longer supported.");
  if (agentPackage(q, input.workspaceId, input.agent))
    throw new RunnerAgentUpdateError(
      `${name(input.agent)} comes from its installed plugin. Update the plugin under Workspace › Plugins instead.`,
    );
  const current = yield* runnerAgentCurrentVersionSteps(q, input.runnerId, input.agent);
  if (current === null)
    throw new RunnerAgentUpdateError(
      `This runner does not report ${name(input.agent)}. Update the runner package first.`,
    );
  const row = yield* readAgentVersionSteps(q, input.agent, input.version);
  if (!row || row.status !== "eligible")
    throw new RunnerAgentUpdateError(
      `${name(input.agent)} ${input.version} is not an eligible version${row?.reason ? `: ${row.reason}` : "."}`,
    );
  if (current === input.version)
    throw new RunnerAgentUpdateError(
      `This runner already runs ${name(input.agent)} ${input.version}.`,
    );
  yield* saveTarget(
    q,
    input.runnerId,
    {
      id: input.id,
      agent: input.agent,
      version: input.version,
      integrity: row.integrity,
      nativeVersion: row.nativeVersion,
      packages: yield* input.catalogPackages(q, input.agent, row.nativeVersion),
    },
    input,
  );
}

type UpdateAllRequest = Omit<Request, "id"> & {
  id: () => string;
  runnerIds?: readonly string[];
  agents?: readonly string[];
  catalogPackages: CatalogPackages;
};

export function* requestAllRunnerAgentUpdatesSteps(q: Q, input: UpdateAllRequest) {
  const { runner, runnerAgent, runnerAgentTarget } = q.t;
  const offered = new Map(
    (yield* agentCatalogSummarySteps(q))
      .filter((entry) => entry.offered !== null)
      .map((entry) => [entry.agent, entry.offered!] as const),
  );
  const rows = yield* q.all(
    q.orm
      .select({
        runnerId: runnerAgent.runnerId,
        agent: runnerAgent.agent,
        version: runnerAgent.version,
      })
      .from(runnerAgent)
      .innerJoin(runner, eq(runner.id, runnerAgent.runnerId))
      .where(
        and(
          eq(runner.workspaceId, input.workspaceId),
          isNull(runner.revokedAt),
          ne(runner.status, "revoked"),
          eq(runnerAgent.status, "current"),
          input.runnerIds && inArray(runner.id, input.runnerIds),
          input.agents && inArray(runnerAgent.agent, input.agents),
        ),
      )
      .orderBy(runnerAgent.runnerId, runnerAgent.agent),
  );
  let count = 0;
  for (const row of rows) {
    if (!legacyAgent(row.agent) || row.agent === "grok") continue;
    if (agentPackage(q, input.workspaceId, row.agent)) continue;
    const version = offered.get(row.agent);
    /* Invariant: Only forward: a runner already on a newer version (one still inside its 48
     * hours, say) is never moved back to the catalog's newest eligible one.
     */
    if (!version || Bun.semver.order(version, row.version) <= 0) continue;
    const pending = yield* q.one(
      q.orm
        .select({ id: runnerAgentTarget.id, version: runnerAgentTarget.version })
        .from(runnerAgentTarget)
        .where(
          and(eq(runnerAgentTarget.runnerId, row.runnerId), eq(runnerAgentTarget.agent, row.agent)),
        ),
    );
    const failed =
      pending !== undefined &&
      (yield* q.one(
        q.orm
          .select({ one: sql`1` })
          .from(runnerAgent)
          .where(
            and(
              eq(runnerAgent.runnerId, row.runnerId),
              eq(runnerAgent.agent, row.agent),
              eq(runnerAgent.status, "failed"),
              eq(runnerAgent.targetId, pending.id),
            ),
          ),
      )) !== undefined;
    if (
      pending &&
      !failed &&
      (pending.version === version || input.userId === AUTO_AGENT_UPDATE_ACTOR)
    )
      continue;
    const catalog = (yield* readAgentVersionSteps(q, row.agent, version))!;
    yield* saveTarget(
      q,
      row.runnerId,
      {
        id: input.id(),
        agent: row.agent,
        version,
        integrity: catalog.integrity,
        nativeVersion: catalog.nativeVersion,
        packages: yield* input.catalogPackages(q, row.agent, catalog.nativeVersion),
      },
      input,
    );
    count++;
  }
  return count;
}
