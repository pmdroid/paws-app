import {
  AGENTS_EXAMPLE_LINE,
  isImplementer,
  readInstallationAgents,
  type AgentProfile,
  type AgentProfiles,
} from "../config";
import { isResponseTaskMode, type ResponseTaskMode } from "../core";
import { legacyAgent } from "../runner-protocol";
import * as db from "../db";
import { REPOSITORY_CONFIG_PATH, type RepositoryConfig } from "../repository-config";
import { missingAgentAccountSteps } from "./item-reads";

type ItemAgent =
  | { override?: AgentProfile; reason: null }
  | { reason: string; retired?: boolean; override?: undefined };

/* Why: Whether the item can have a coding agent at all, and the one that a person or a recovery
 * chose for it. Everything else comes from paws.yaml. */
export function* itemAgentSteps(q: db.Q, itemId: string): db.Steps<ItemAgent | null> {
  if (!q.workspaceAgents) return null;
  const workspaceId = (yield* db.itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  if (!workspaceId) return { reason: "Waiting for the item’s workspace" };
  const key = "item-implementer:" + itemId;
  const { recoveryAgent } = yield* db.pendingRestartHandoffSteps(q, itemId);
  const runId = (yield* db.getWorkItemSteps(q, itemId))?.currentRunId;
  const snapshot = runId
    ? ((yield* db.getRunProfileSteps(q, runId)) as {
        profiles?: { implementer?: AgentProfile };
        sources?: { implementer?: string };
      } | null)
    : null;
  const override =
    recoveryAgent && isImplementer(recoveryAgent)
      ? { agent: recoveryAgent, model: null }
      : snapshot?.sources?.implementer === "override"
        ? snapshot.profiles?.implementer
        : undefined;
  const agent = override?.agent ?? snapshot?.profiles?.implementer?.agent;
  if (agent && !db.workspaceAgent(q, workspaceId, agent))
    return {
      reason: db.workspaceAgentProblem(q, workspaceId, agent),
      retired: agent === "grok",
    };
  let saved = yield* db.readSettingSteps(q, key);
  if (!saved) {
    // Invariant: The first look at an item and a workspace switch must agree which happened first.
    saved = yield* q.transaction(function* (tx): db.Steps<string | null> {
      yield* db.lockWorkspacePluginSwitchesSteps(tx, workspaceId);
      const offAtPin = runId ? [] : (yield* db.workspacePluginSwitchesSteps(tx, workspaceId)).off;
      const pin = JSON.stringify({ workspaceId, offAtPin });
      return (yield* db.claimSettingSteps(tx, key, pin, Date.now()))
        ? pin
        : yield* db.readSettingSteps(tx, key);
    });
  }
  const pin = saved ? (JSON.parse(saved) as { workspaceId: string }) : null;
  if (pin?.workspaceId !== workspaceId) return { reason: "Waiting for the item’s workspace" };
  return { ...(override ? { override } : {}), reason: null };
}

// Why: What a person has to add before code work can start, or the agents that the file names.
export function repositoryAgents(file: RepositoryConfig): AgentProfiles | string {
  if (file.missing)
    return `\`${REPOSITORY_CONFIG_PATH}\` is not committed on the branch that work starts from. Paws takes its agents from this file. Add it, for example with ${AGENTS_EXAMPLE_LINE}.`;
  if (file.error) return file.error;
  const { implementer, reviewer } = file.agents ?? {};
  if (implementer && reviewer) return { implementer, reviewer };
  const missing = implementer ? "reviewer" : reviewer ? "implementer" : "agents";
  return `\`${REPOSITORY_CONFIG_PATH}\` names no ${missing}. Name an implementer and a reviewer, for example ${AGENTS_EXAMPLE_LINE}.`;
}

export function agentNotInstalled(
  q: db.Q,
  workspaceId: string,
  file: string,
  uses: Iterable<readonly [use: string, agent: string]>,
): string | null {
  if (!q.workspaceAgents) return null;
  for (const [use, agent] of uses) {
    if (db.workspaceAgent(q, workspaceId, agent)) continue;
    const problem = q.workspaceAgents(workspaceId).some(({ id }) => id === agent)
      ? "can't start with its current plugin settings"
      : "isn't installed";
    return `${file} names ${db.runnerAgentName(agent)} as ${use}, and that agent ${problem}. Add it under Plugins, or name another agent in the file.`;
  }
  return null;
}

export function* repositoryAgentsProblemSteps(
  q: db.Q,
  itemId: string,
  file: RepositoryConfig,
): db.Steps<string | null> {
  const agents = repositoryAgents(file);
  if (typeof agents === "string") return agents;
  const workspaceId = (yield* db.itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  if (!workspaceId) return null;
  const uses: Array<[string, string]> = [
    ["the implementer", agents.implementer.agent],
    ["the reviewer", agents.reviewer.agent],
  ];
  for (const [name, preset] of Object.entries(file.agents?.presets ?? {}))
    uses.push(
      [`the implementer of preset ${name}`, preset.implementer.agent],
      [`the reviewer of preset ${name}`, preset.reviewer.agent],
    );
  return agentNotInstalled(q, workspaceId, `\`${REPOSITORY_CONFIG_PATH}\``, uses);
}

export type ItemProfiles = { profiles: AgentProfiles; source: "repository" | "workspace" };

/* Why: Work in a repository or folder uses the agents of its paws.yaml, and work without one uses
 * those of the installation's paws.yaml. A string says why there are none. */
export function* itemProfilesSteps(
  q: db.Q,
  itemId: string,
  file: RepositoryConfig | undefined,
  options: { home: string; readsRepositories: boolean; placing?: boolean },
): db.Steps<ItemProfiles | string> {
  if (file) {
    const profiles = repositoryAgents(file);
    if (typeof profiles === "string") return profiles;
    return (
      (yield* repositoryAgentsProblemSteps(q, itemId, file)) ?? { profiles, source: "repository" }
    );
  }
  const workspaceId = (yield* db.itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  const installation = readInstallationAgents(options.home);
  const uses = !options.readsRepositories || (yield* db.taskNeedsNoRepositorySteps(q, itemId));
  if (uses || (options.placing && installation.profiles)) {
    if (!installation.profiles) return installation.error;
    const { implementer, reviewer } = installation.profiles;
    const response = isResponseTaskMode(yield* db.getTaskModeSteps(q, itemId));
    const problem =
      workspaceId &&
      agentNotInstalled(q, workspaceId, "The installation's `paws.yaml`", [
        ["the implementer", implementer.agent],
        ...(response ? [] : [["the reviewer", reviewer.agent] as const]),
      ]);
    if (!problem) return { profiles: installation.profiles, source: "workspace" };
    if (uses) return problem;
  }
  if (!options.placing || !workspaceId)
    return `Paws reads the agents from \`${REPOSITORY_CONFIG_PATH}\` once this work has a repository.`;
  return yield* standInProfilesSteps(q, itemId, workspaceId);
}

/* Why: Work whose repository isn't known yet has no paws.yaml to read. Any signed-in agent gets it
 * as far as the repository question, and its run then takes the agents of the chosen repository. */
function* standInProfilesSteps(
  q: db.Q,
  itemId: string,
  workspaceId: string,
): db.Steps<ItemProfiles | string> {
  const { off } = yield* db.workspacePluginSwitchesSteps(q, workspaceId);
  let first: ItemProfiles | undefined;
  for (const { id, program } of q.workspaceAgents?.(workspaceId) ?? []) {
    if (program === null || off.includes("agent-provider:" + id)) continue;
    const profile = { agent: id as AgentProfile["agent"], model: null };
    const found: ItemProfiles = {
      profiles: { implementer: profile, reviewer: profile },
      source: "workspace",
    };
    if (!(yield* missingAgentAccountSteps(q, itemId, found.profiles))) return found;
    first ??= found;
  }
  return first ?? "Add a coding agent under Plugins.";
}

export function unsupportedProviderCommand(agent: string, mode: ResponseTaskMode | "probe") {
  if (legacyAgent(agent)) return null;
  return mode === "probe"
    ? `The runner cannot verify the model for ${agent} during independent review preparation.`
    : `The runner cannot use ${agent} for ${mode} tasks. This plugin supports code tasks only.`;
}

export function* itemAgentWaitSteps(q: db.Q, itemId: string) {
  return (yield* itemAgentSteps(q, itemId))?.reason ?? null;
}

export function* itemPluginProfilesWaitSteps(
  q: db.Q,
  itemId: string,
  profiles: AgentProfiles,
  requiresReview = false,
  pinAllowed = false,
): db.Steps<string | null> {
  if (!q.workspaceAgents) return null;
  const workspaceId = (yield* db.itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  if (!workspaceId) return null;
  const mode = yield* db.getTaskModeSteps(q, itemId);
  const roles =
    !requiresReview && isResponseTaskMode(mode)
      ? (["implementer"] as const)
      : (["implementer", "reviewer"] as const);
  const check = function* (tx: db.Q): db.Steps<string | null> {
    if (pinAllowed) yield* db.lockWorkspacePluginSwitchesSteps(tx, workspaceId);
    const key = "item-implementer:" + itemId;
    const raw = yield* db.readSettingSteps(tx, key);
    if ((yield* db.getWorkItemSteps(tx, itemId))?.currentRunId && !raw) return null;
    for (const role of roles) {
      const { agent } = profiles[role];
      if (yield* db.itemWorkspaceAgentOffSteps(tx, itemId, workspaceId, agent))
        return (
          agent +
          " is off for this workspace. Turn this plugin on, or name another " +
          role +
          " in paws.yaml."
        );
    }
    // Invariant: A formerly disabled role that became available and starts work stays available to this item.
    if (pinAllowed && raw) {
      const pin = JSON.parse(raw) as { workspaceId: string; offAtPin?: string[] };
      const allowed = new Set(roles.map((role) => "agent-provider:" + profiles[role].agent));
      const offAtPin = (pin.offAtPin ?? []).filter((id) => !allowed.has(id));
      if (pin.workspaceId === workspaceId && offAtPin.length !== (pin.offAtPin ?? []).length)
        yield* db.updateSettingSteps(
          tx,
          key,
          () => JSON.stringify({ ...pin, offAtPin }),
          Date.now(),
        );
    }
    return null;
  };
  return pinAllowed ? yield* q.transaction(check) : yield* check(q);
}
