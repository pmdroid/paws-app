import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { agentIdProblem } from "./agent-id";
import { runnerAgentCurrentVersionSteps } from "./runner-agents";
import type { Q } from "./db";
import { claimSettingSteps, readSettingSteps, updateSettingSteps } from "./settings";
import { workspacePluginSwitchesSteps } from "./workspace-plugin-switches";
import { auditWorkspaceAccessSteps, workspaceMemberUsable } from "./workspace";

export function workspaceAgent(q: Q, workspaceId: string, agent: string) {
  if (q.workspaceAgents)
    return q.workspaceAgents(workspaceId).find((a) => a.id === agent && a.program !== null);
  return agentIdProblem(q, agent, "dispatch")
    ? undefined
    : { id: agent, version: null, program: undefined };
}

export function workspaceAgentProblem(q: Q, workspaceId: string, agent: string) {
  const registered = q.workspaceAgents?.(workspaceId).find((a) => a.id === agent);
  return registered?.program === null
    ? "The installed plugin cannot launch " + agent + " with its current configuration"
    : "Agent not installed: " + agent;
}

/* Invariant: Names the agent version that a runner starts. A plugin's program must be installed at exactly the plugin's version, while our own agents run at the version that came with the runner. */
export function* runnerAgentPinSteps(q: Q, workspaceId: string, runnerId: string, agent: string) {
  const provider = workspaceAgent(q, workspaceId, agent);
  if (!provider) return null;
  const { version, program } = provider;
  const installed = yield* runnerAgentCurrentVersionSteps(q, runnerId, agent, program?.id);
  if (program && installed !== program.version) return null;
  return JSON.stringify([agent, version, program?.id, installed]);
}

const key = (id: string) => "workspace-implementer:" + id;
const profile = z.strictObject({
  agent: z.string().min(1).max(64),
  model: z.string().nullable(),
  effort: z.string().optional(),
});
type AgentChoice = z.infer<typeof profile>;
const choice = z.strictObject({ version: z.number().int().positive(), profile });

export function* preserveAgentChoicesSteps(q: Q, current: AgentChoice, now: number) {
  // Invariant: Only workspaces present at the upgrade inherit the previous deployment default.
  if (!(yield* claimSettingSteps(q, "agent-choices-migrated", "1", now))) return;
  const saved = JSON.stringify(choice.parse({ version: 1, profile: current }));
  const w = q.t.workspace;
  const rows = yield* q.all(q.orm.select({ id: w.id }).from(w).orderBy(w.id));
  for (const { id } of rows) yield* claimSettingSteps(q, key(id), saved, now);
}

export function* workspaceAgentChoiceSteps(q: Q, workspaceId: string) {
  const off = (yield* workspacePluginSwitchesSteps(q, workspaceId)).off;
  const registered = (q.workspaceAgents?.(workspaceId) ?? []).filter(
    (agent) => !off.includes("agent-provider:" + agent.id),
  );
  const agents = registered.filter((a) => a.program !== null);
  const raw = yield* readSettingSteps(q, key(workspaceId));
  const stored = raw === null ? null : choice.parse(JSON.parse(raw));
  const saved = stored?.profile;
  const selected = saved ?? (agents.length === 1 ? { agent: agents[0]!.id, model: null } : null);
  const provider = agents.find((a) => a.id === selected?.agent);
  const reason = provider
    ? null
    : saved
      ? workspaceAgentProblem(q, workspaceId, saved.agent)
      : agents.length
        ? "Ask a workspace admin to choose a coding agent"
        : registered.length
          ? workspaceAgentProblem(q, workspaceId, registered[0]!.id)
          : "Add a coding agent";
  const revision = JSON.stringify([
    stored?.version ?? 0,
    agents.map(({ id, version, program }) => [id, version, program?.id]),
  ]);
  return { agents, selected, reason, revision, version: stored?.version ?? 0 };
}

// Why: A second installed agent would otherwise leave a workspace that worked with its only one without a choice.
export function* keepOnlyAgentSteps(q: Q, workspaceId: string, only: AgentChoice, now: number) {
  const saved = JSON.stringify(choice.parse({ version: 1, profile: only }));
  yield* claimSettingSteps(q, key(workspaceId), saved, now);
}

export const ChooseAgent = z.strictObject({ agent: z.string(), revision: z.string() });

export function* chooseWorkspaceAgentSteps(
  q: Q,
  who: { workspaceId: string; userId: string },
  input: z.infer<typeof ChooseAgent>,
  now: number,
) {
  const { workspaceId, userId } = who;
  const { workspace: w, workspaceMember: m } = q.t;
  // Invariant: Serialize first writes too, when the workspace has no saved choice to lock.
  const workspace = yield* q.one(
    q.orm.select({ id: w.id }).from(w).where(eq(w.id, workspaceId)).for("update"),
  );
  const member = yield* q.one(
    q.orm
      .select({ role: m.role, active: m.active, revokedAt: m.revokedAt })
      .from(m)
      .where(and(eq(m.workspaceId, workspaceId), eq(m.userId, userId)))
      .for("update"),
  );
  if (!workspace || !workspaceMemberUsable(member) || member.role !== "admin") return 403;
  const current = yield* workspaceAgentChoiceSteps(q, workspaceId);
  if (input.revision !== current.revision) return 409;
  if (!current.agents.some((a) => a.id === input.agent)) return 400;
  const next =
    current.selected?.agent === input.agent
      ? current.selected
      : { agent: input.agent, model: null };
  yield* updateSettingSteps(
    q,
    key(workspaceId),
    () => JSON.stringify({ version: current.version + 1, profile: next }),
    now,
  );
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId,
    userId,
    action: "choose_agent",
    subject: input.agent,
    now,
  });
  return 200;
}
