import { storedRow } from "./stored-row";
import type { RunnerAgentStatus } from "../runner-protocol";
import { agentLabel, requireAgentId } from "./agent-id";
import { and, eq, inArray } from "drizzle-orm";
import type { Q, Db, Steps } from "./db";

type RunnerAgentReport = {
  agent: string;
  version: string;
  status: RunnerAgentStatus;
  target?: string;
  error?: string;
};

export type RunnerAgentView = {
  agent: string;
  name: string;
  version: string;
  status: RunnerAgentStatus;
  error: string | null;
  reportedAt: number;
};

/* Invariant: True when the runner first reports an agent, or another version of it, as installed. */
export function* recordRunnerAgentsSteps(
  q: Q,
  runnerId: string,
  agents: readonly RunnerAgentReport[],
  reportedAt: number,
): Steps<boolean> {
  const { runnerAgent } = q.t;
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
  let installed = false;
  for (const [id, values] of reported) {
    const before = stored.get(id);
    if (
      values.status === "current" &&
      (before?.version !== values.version || before.targetId !== values.targetId)
    )
      installed = true;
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
  return installed;
}

export async function listRunnerAgents(store: Db, runnerId: string): Promise<RunnerAgentView[]> {
  return store.run((q) => listRunnerAgentsSteps(q, runnerId));
}

/* Invariant: Every agent that the runner's list names, with the reason when its install failed. */
export function* listRunnerAgentsSteps(q: Q, runnerId: string): Steps<RunnerAgentView[]> {
  const { runnerAgent } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        agent: runnerAgent.agent,
        version: runnerAgent.version,
        status: runnerAgent.status,
        error: runnerAgent.error,
        reportedAt: runnerAgent.reportedAt,
      })
      .from(runnerAgent)
      .where(eq(runnerAgent.runnerId, runnerId)),
  );
  return rows
    .map((row) => ({
      ...storedRow(runnerAgent, row, `${runnerId} ${row.agent}`, ["status"]),
      name: agentLabel(q, row.agent),
    }))
    .sort((a, b) => a.agent.localeCompare(b.agent));
}

function* currentRunnerAgentSteps(q: Q, runnerId: string, agent: string) {
  const { runnerAgent: a } = q.t;
  return yield* q.one(
    q.orm
      .select({ version: a.version, reportedAt: a.reportedAt })
      .from(a)
      .where(and(eq(a.runnerId, runnerId), eq(a.agent, agent), eq(a.status, "current"))),
  );
}

export function* runnerAgentCurrentVersionSteps(q: Q, runnerId: string, agent: string) {
  return (yield* currentRunnerAgentSteps(q, runnerId, agent))?.version ?? null;
}

/* Invariant: "since" is when the runner first reported what it has now. A repeated report doesn't move it. */
export function* runnerAgentCurrentSinceSteps(q: Q, runnerId: string, agent: string) {
  const row = yield* currentRunnerAgentSteps(q, runnerId, agent);
  return { version: row?.version ?? null, since: row?.reportedAt ?? 0 };
}

/* Invariant: Without `targetId`, what the runner says of the agent at whatever version it was given. */
export function* runnerAgentReportSteps(q: Q, runnerId: string, agent: string, targetId?: string) {
  const { runnerAgent: a } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ status: a.status, version: a.version, error: a.error })
      .from(a)
      .where(
        and(
          eq(a.runnerId, runnerId),
          eq(a.agent, agent),
          targetId === undefined ? undefined : eq(a.targetId, targetId),
        ),
      ),
  );
  return bestReport(rows);
}

type ReportRow = { status: RunnerAgentStatus; version: string; error: string | null };
function bestReport(rows: readonly ReportRow[]) {
  const by = (status: RunnerAgentStatus) => rows.find((row) => row.status === status);
  const row = by("current") ?? by("failed") ?? rows[0];
  if (!row) return null;
  const error = row.status === "failed" ? (row.error ?? "the installer gave no reason") : null;
  return { ...row, error };
}

/* Invariant: What `runnerAgentReportSteps` says, for the runners that were read here. */
export function* runnerAgentReportsSteps(q: Q, runnerIds: readonly string[]) {
  const { runnerAgent: a } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        ...{ runnerId: a.runnerId, agent: a.agent, targetId: a.targetId },
        ...{ status: a.status, version: a.version, error: a.error },
      })
      .from(a)
      .where(inArray(a.runnerId, [...runnerIds])),
  );
  return (runnerId: string, agent: string, targetId?: string) =>
    bestReport(
      rows
        .filter(
          (row) =>
            row.runnerId === runnerId &&
            row.agent === agent &&
            (targetId === undefined || row.targetId === targetId),
        )
        .map(({ status, version, error }) => ({ status, version, error })),
    );
}
