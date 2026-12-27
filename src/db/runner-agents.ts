import { legacyAgent } from "../runner-protocol";
import { requireAgentId } from "./agent-id";
import { and, eq } from "drizzle-orm";
import type { Q, Db } from "./db";
import { workspaceAgent } from "./workspace-agents";

type ReportedStatus = "current" | "installing" | "waiting" | "failed";

type RunnerAgentReport = {
  agent: string;
  version: string;
  status: ReportedStatus;
  target?: string;
  sessions?: number;
  error?: string;
};

export type RunnerAgentView = {
  agent: string;
  current: string | null;
  reportedAt: number | null;
};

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
        status: runnerAgent.status,
        reportedAt: runnerAgent.reportedAt,
      })
      .from(runnerAgent)
      .where(eq(runnerAgent.runnerId, runnerId)),
  );
  const views = new Map<string, RunnerAgentView>();
  for (const { agent, version, status, reportedAt } of rows) {
    if (!legacyAgent(agent) || agent === "grok") continue;
    const seen = views.get(agent);
    views.set(agent, {
      agent,
      current: status === "current" ? version : (seen?.current ?? null),
      reportedAt: Math.max(seen?.reportedAt ?? 0, reportedAt),
    });
  }
  return [...views.values()].sort((a, b) => a.agent.localeCompare(b.agent));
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
