import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { agentIdProblem } from "./agent-id";
import { commandAgentPackage, legacyAgent, type RunnerCommand } from "../runner-protocol";
import {
  runnerAgentBuiltinVersionSteps,
  runnerAgentCurrentVersionSteps,
  runnerAgentPackageStateSteps,
} from "./runner-agents";
import { getRunProfileSteps, saveRunProfileSteps } from "./run-profiles";
import type { Q } from "./db";
import { claimSettingSteps, readSettingSteps, updateSettingSteps } from "./settings";
import { workspacePluginSwitchesSteps } from "./workspace-plugin-switches";
import { auditWorkspaceAccessSteps, workspaceMemberUsable } from "./workspace";

export function workspaceAgent(q: Q, workspaceId: string, agent: string) {
  if (q.workspaceAgents)
    return q.workspaceAgents(workspaceId).find((a) => a.id === agent && a.program !== null);
  return agentIdProblem(q, agent, "dispatch")
    ? undefined
    : { id: agent, version: null, program: undefined, packageTarget: undefined };
}

export function workspaceAgentProblem(q: Q, workspaceId: string, agent: string) {
  const registered = q.workspaceAgents?.(workspaceId).find((a) => a.id === agent);
  return registered?.program === null
    ? "The installed plugin cannot launch " + agent + " with its current configuration"
    : "Agent not installed: " + agent;
}

/* Invariant: With a command, the pin names the copy that this command starts. Without one, a runner fits once it has the agent's package or has reported that it can't install it. */
export function* runnerAgentPinSteps(
  q: Q,
  workspaceId: string,
  runnerId: string,
  agent: string,
  command?: RunnerCommand,
) {
  const provider = workspaceAgent(q, workspaceId, agent);
  if (!provider) return null;
  const { version, program, packageTarget } = provider;
  if (legacyAgent(agent)) {
    const started = command && commandAgentPackage(command);
    if (started && started.id !== packageTarget?.id) return null;
    if (packageTarget && (started || !command)) {
      const state = yield* runnerAgentPackageStateSteps(q, runnerId, packageTarget);
      if (state === "ready")
        return JSON.stringify([
          agent,
          packageTarget.implementation.version,
          packageTarget.id,
          packageTarget.version,
        ]);
      if (started || state === "waiting") return null;
    }
  }
  const installed = program
    ? yield* runnerAgentCurrentVersionSteps(q, runnerId, agent, program.id)
    : yield* runnerAgentBuiltinVersionSteps(q, runnerId, agent);
  if (program && installed !== program.version) return null;
  return JSON.stringify([agent, version, program?.id, installed]);
}

type AgentCopy =
  | { kind: "builtin"; version: string }
  | { kind: "package"; package: string; version: string };
export type AgentCopies = Record<string, AgentCopy>;

const packageCopy = (pin: { package: string; version: string }): AgentCopy => ({
  kind: "package",
  package: pin.package,
  version: pin.version,
});

/* Why: What a new run saves for each of our own agents, so its later turns, retries and reviews stay on the same copy. */
export function agentCopies(q: Q, workspaceId: string): AgentCopies | undefined {
  const copies: AgentCopies = {};
  for (const { id, version, packageTarget } of q.workspaceAgents?.(workspaceId) ?? [])
    if (legacyAgent(id))
      copies[id] = packageTarget
        ? packageCopy(packageTarget.implementation)
        : { kind: "builtin", version };
  return Object.keys(copies).length ? copies : undefined;
}

/* Invariant: The package whose programs this command has to start, or undefined for the runner's own copy. A run without a saved choice started before the package was installed and stays on the runner's own copy. A run whose package was removed or can't be installed goes on with the runner's own copy, and that is saved. */
export function* chooseAgentPackageSteps(q: Q, command: RunnerCommand, now: number) {
  const agent =
    "profile" in command ? command.profile.agent : "agent" in command ? command.agent : null;
  if (!agent || !legacyAgent(agent) || !("account" in command) || !command.account) return;
  const registered = q.workspaceAgents?.(command.workspaceId).find((a) => a.id === agent);
  if (!registered) return;
  const target = registered.packageTarget;
  const state = target && (yield* runnerAgentPackageStateSteps(q, command.runnerId, target));
  if (!("runId" in command)) return state === "ready" ? target : undefined;
  const snapshot = (yield* getRunProfileSteps(q, command.runId)) as {
    agentCopies?: AgentCopies;
  } | null;
  const saved = snapshot?.agentCopies?.[agent];
  if (!saved) return;
  if (saved.kind === "package" && state === "waiting")
    throw new Error("Waiting for the runner to install the agent's package.");
  const chosen = saved.kind === "package" && state === "ready" ? target : undefined;
  const used: AgentCopy = chosen
    ? packageCopy(chosen.implementation)
    : { kind: "builtin", version: registered.version };
  if (!Bun.deepEquals(saved, used)) {
    const copies = { ...snapshot!.agentCopies, [agent]: used };
    yield* saveRunProfileSteps(q, command.runId, { ...snapshot, agentCopies: copies }, now);
  }
  return chosen;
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
  const agents = registered
    .filter((a) => a.program !== null)
    .map(({ packageTarget: _, ...agent }) => agent);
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
