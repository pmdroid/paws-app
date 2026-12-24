import { and, eq, exists, inArray, ne, isNull, sql } from "drizzle-orm";
import { type Q, type Db, type Steps } from "./db";
import { auditWorkspaceAccessSteps } from "./workspace";
import { agentCatalogSummarySteps, readAgentVersionSteps } from "./agent-versions";

type ReportedStatus = "current" | "installing" | "waiting" | "failed";

/** A coding agent version as a runner reported it in its heartbeat. */
type RunnerAgentReport = {
  agent: string;
  version: string;
  status: ReportedStatus;
  target?: string;
  sessions?: number;
  error?: string;
};

/** A package the catalog checked, with the integrity Paws first saw for it on npm. */
export type CatalogPackage = { name: string; version: string; integrity: string };

/** The native build package and its platform packages the catalog checked for an agent version. */
type CatalogPackages = (
  q: Q,
  agent: string,
  nativeVersion: string | null,
) => Steps<CatalogPackage[]>;

/** The version someone chose on the Runners page, sent to the runner until it runs it. */
type RunnerAgentTargetRow = {
  id: string;
  agent: string;
  version: string;
  /** The npm sha512 of the agent package, as the catalog checked it. */
  integrity: string;
  nativeVersion: string | null;
  /** The native and platform packages the runner must install with exactly these integrities. */
  packages: CatalogPackage[];
};

/** What the runner card shows for one coding agent. */
export type RunnerAgentView = {
  agent: string;
  /** The version new sessions start; null before the runner reports one. */
  current: string | null;
  /** The version asked for and how it is going, until the runner runs it. */
  pending: {
    version: string;
    /** `requested` until the runner picks it up. */
    status: "requested" | "installing" | "waiting" | "failed";
    /** Sessions still on the old version while `waiting`. */
    sessions: number | null;
    error: string | null;
    requestedAt: number;
  } | null;
  reportedAt: number | null;
};

/** A request the Runners page cannot make, with a message for the person who made it. */
export class RunnerAgentUpdateError extends Error {}

const NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  opencode: "OpenCode",
};
const name = (agent: string) => NAMES[agent] ?? agent;
/** How people know an agent, such as "Claude" for `claude`. */
export const runnerAgentName = name;

export function* recordRunnerAgentsSteps(
  q: Q,
  runnerId: string,
  agents: readonly RunnerAgentReport[],
  reportedAt: number,
) {
  const { runnerAgent, runnerAgentTarget } = q.t;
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

type TargetRecord = RunnerAgentTargetRow & { requestedAt: number };

function* targets(q: Q, runnerId: string) {
  const { runnerAgentTarget } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        id: runnerAgentTarget.id,
        agent: runnerAgentTarget.agent,
        version: runnerAgentTarget.version,
        integrity: runnerAgentTarget.integrity,
        nativeVersion: runnerAgentTarget.nativeVersion,
        packages: runnerAgentTarget.packages,
        requestedAt: runnerAgentTarget.requestedAt,
      })
      .from(runnerAgentTarget)
      .where(eq(runnerAgentTarget.runnerId, runnerId))
      .orderBy(runnerAgentTarget.agent),
  );
  return rows.map((row): TargetRecord => ({
    ...row,
    packages: row.packages as CatalogPackage[],
  }));
}

/**
 * Why Paws no longer sends a target, or null. It must still be eligible in the catalog with the
 * integrity it was chosen with.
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
  const { runnerAgent } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        agent: runnerAgent.agent,
        version: runnerAgent.version,
        status: sql<ReportedStatus>`${runnerAgent.status}`,
        error: runnerAgent.error,
        sessions: runnerAgent.sessions,
        targetId: runnerAgent.targetId,
        reportedAt: runnerAgent.reportedAt,
      })
      .from(runnerAgent)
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
  return [...views.values()]
    .filter((entry) => entry.agent !== "grok")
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

export function* runnerAgentCurrentVersionSteps(q: Q, runnerId: string, agent: string) {
  const { runnerAgent } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ version: runnerAgent.version })
      .from(runnerAgent)
      .where(
        and(
          eq(runnerAgent.runnerId, runnerId),
          eq(runnerAgent.agent, agent),
          eq(runnerAgent.status, "current"),
        ),
      ),
  );
  return row?.version ?? null;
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
  // The runner refuses a target without the native and platform packages to check.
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

/** Ask a runner to run `version` of `agent`. Only an eligible catalog version can be chosen. */
type UpdateRequest = Request & {
  runnerId: string;
  agent: string;
  version: string;
  catalogPackages: CatalogPackages;
};

export function* requestRunnerAgentUpdateSteps(q: Q, input: UpdateRequest) {
  yield* activeRunner(q, input.runnerId, input.workspaceId);
  if (input.agent === "grok") throw new RunnerAgentUpdateError("Grok is no longer supported.");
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

/**
 * Ask every active runner in the workspace to run the newest eligible version of each agent it
 * reports. Returns how many agents were asked to update.
 */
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
    if (row.agent === "grok") continue;
    const version = offered.get(row.agent);
    // Only forward: a runner already on a newer version (one still inside its 48 hours, say)
    // is never moved back to the catalog's newest eligible one.
    if (!version || Bun.semver.order(version, row.version) <= 0) continue;
    const pending = yield* q.one(
      q.orm
        .select({ id: runnerAgentTarget.id, version: runnerAgentTarget.version })
        .from(runnerAgentTarget)
        .where(
          and(eq(runnerAgentTarget.runnerId, row.runnerId), eq(runnerAgentTarget.agent, row.agent)),
        ),
    );
    // A request on its way is left alone; a failed one is asked again under a new id, which
    // the installer treats as a new request.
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
