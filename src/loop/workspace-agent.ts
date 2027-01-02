import type { AgentProfile, AgentProfiles } from "../config";
import { isOwnAgent, shippedPluginLabel } from "../plugins";
import * as db from "../db";
import { itemOwnerScopeSteps } from "../runner-placement";
import { REPOSITORY_CONFIG_PATH, type RepositoryConfig } from "../repository-config";
import { missingAgentAccountSteps } from "./item-reads";

// Why: One line, so that it reads the same inside a sentence, a question and a note.
function fileExample(q: Pick<db.Q, "agentProviders">) {
  const agents = [...(q.agentProviders?.() ?? [])];
  const implementer = agents[0]?.[0] ?? "<agent>";
  const reviewers = agents.flatMap(([id, { review }]) => (review ? [id] : []));
  const reviewer = reviewers.find((id) => id !== implementer) ?? reviewers[0] ?? "<agent>";
  return `\`{version: 1, vm: {providers: [host]}, agents: {implementer: {agent: ${implementer}}, reviewer: {agent: ${reviewer}}}}\``;
}

/* Why: The agent of the run is no longer installed, and these can continue in its place. */
export type GoneAgent = { agent: string; installed: string[] };

type ItemAgent =
  | { override?: AgentProfile; reason: null }
  | { reason: string; gone?: GoneAgent; override?: undefined };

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
    recoveryAgent && db.agentFacts(q, recoveryAgent)
      ? { agent: recoveryAgent, model: null }
      : snapshot?.sources?.implementer === "override"
        ? snapshot.profiles?.implementer
        : undefined;
  const agent = override?.agent ?? snapshot?.profiles?.implementer?.agent;
  if (agent && !db.workspaceAgent(q, workspaceId, agent)) {
    const agents = q.workspaceAgents(workspaceId);
    const installed = agents.flatMap(({ id, program }) => (program !== null ? id : []));
    return {
      reason: db.workspaceAgentProblem(q, workspaceId, agent),
      ...(installed.length && !agents.some(({ id }) => id === agent)
        ? { gone: { agent, installed } }
        : {}),
    };
  }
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
export function repositoryAgents(
  q: Pick<db.Q, "agentProviders">,
  file: RepositoryConfig,
): AgentProfiles | string {
  if (file.missing)
    return `\`${REPOSITORY_CONFIG_PATH}\` is not committed on the branch that work starts from. Paws takes its agents and where its VMs run from this file. Add it, for example with ${fileExample(q)}. \`host\` is your own Linux machine. To use a cloud provider, put its name there.`;
  if (file.error) return file.error;
  const { implementer, reviewer } = file.agents ?? {};
  if (implementer && reviewer) return { implementer, reviewer };
  const missing = implementer ? "reviewer" : reviewer ? "implementer" : "agents";
  return `\`${REPOSITORY_CONFIG_PATH}\` names no ${missing}. Name an implementer and a reviewer, for example ${fileExample(q)}.`;
}

type FileUse = { profile: AgentProfile; role: keyof AgentProfiles; preset?: string };

/* Why: A wrong entry must say what to change before any work starts on it, also in a preset that
 * no rule has picked yet. */
function* agentUsesProblemSteps(
  q: db.Q,
  itemId: string,
  workspaceId: string,
  file: string,
  uses: FileUse[],
  installProblem = "",
): db.Steps<string | null> {
  if (!q.workspaceAgents) return null;
  const owner = yield* itemOwnerScopeSteps(q, itemId);
  const { payer } = yield* db.workAccountPolicySteps(q, {
    workspaceId,
    requesterId: owner?.ownerUserId ?? null,
    itemId,
  });
  const tried = installProblem && `Paws tried to install what the file names. ${installProblem} `;
  for (const { profile, role, preset } of uses) {
    const { agent } = profile;
    const use = `the ${role}${preset === undefined ? "" : ` of preset ${preset}`}`;
    const name = db.agentFacts(q, agent)?.label ?? shippedPluginLabel("agent-provider", agent);
    if (!db.workspaceAgent(q, workspaceId, agent)) {
      const problem = q.workspaceAgents(workspaceId).some(({ id }) => id === agent)
        ? "can't start with its current plugin settings"
        : "isn't installed";
      return `${file} names ${name} as ${use}, and that agent ${problem}. ${tried}Add it under Plugins, or name another agent in the file.`;
    }
    if (role === "reviewer" && db.agentFacts(q, agent)?.review === null)
      return `${file} names ${name} as ${use}, and that agent can't review. Name another agent in the file.`;
    const required = payer.types[agent];
    const effective = yield* db.withProviderSteps(q, profile);
    const { provider } = effective;
    if (provider === undefined) continue;
    const label = db.providerLabel(q, provider);
    const named = profile.provider
      ? `${file} names the provider ${label} for ${use}, and`
      : `${file} names ${name} as ${use} without a provider, so it uses ${label}, and`;
    const found = yield* db.providerRouteSteps(q, workspaceId, effective, role);
    if ("problem" in found) return `${named} ${found.problem}${tried && ` ${tried.trimEnd()}`}`;
    const logins = db.providerLogins(q, agent, provider);
    if ((payer.workspace || required === "api_key") && !logins.key) {
      const rule = payer.workspace
        ? "the workspace pays for this work with its API keys"
        : `this workspace allows only API keys for ${name}`;
      const example = (yield* db.agentKeyUsesSteps(q, workspaceId, agent))[0]?.provider;
      const fix = example
        ? `Name a provider that takes one, for example \`provider: ${example}\`.`
        : `No installed provider takes one for ${name}. Add one under Plugins, or name another agent in the file.`;
      return `${named} ${rule}. ${fix}`;
    }
    if (required === "subscription" && !logins.plan)
      return `${named} this workspace allows only plan logins for ${name}. Name a provider with a plan login, or ask an admin to change the rule.`;
  }
  return null;
}

const profileUses = (profiles: AgentProfiles, preset?: string): FileUse[] => [
  { profile: profiles.implementer, role: "implementer", preset },
  { profile: profiles.reviewer, role: "reviewer", preset },
];

export function* repositoryAgentsProblemSteps(
  q: db.Q,
  itemId: string,
  file: RepositoryConfig,
): db.Steps<string | null> {
  const agents = repositoryAgents(q, file);
  if (typeof agents === "string") return agents;
  const workspaceId = (yield* db.itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  if (!workspaceId) return null;
  const uses = profileUses(agents);
  for (const [name, preset] of Object.entries(file.agents?.presets ?? {}))
    uses.push(...profileUses(preset, name));
  return yield* agentUsesProblemSteps(
    q,
    itemId,
    workspaceId,
    `\`${REPOSITORY_CONFIG_PATH}\``,
    uses,
    file.installProblem,
  );
}

export type ItemProfiles = { profiles: AgentProfiles; source: "repository" | "workspace" };

/* Why: Work uses the agents that the paws.yaml of its repository or folder names. A string says
 * why there are none. */
export function* itemProfilesSteps(
  q: db.Q,
  itemId: string,
  file: RepositoryConfig | undefined,
  options: { placing?: boolean } = {},
): db.Steps<ItemProfiles | string> {
  if (file) {
    const profiles = repositoryAgents(q, file);
    if (typeof profiles === "string") return profiles;
    const problem = yield* repositoryAgentsProblemSteps(q, itemId, file);
    if (problem) return problem;
    const implementer = yield* db.withProviderSteps(q, profiles.implementer);
    const reviewer = yield* db.withProviderSteps(q, profiles.reviewer);
    return { profiles: { implementer, reviewer }, source: "repository" };
  }
  const workspaceId = (yield* db.itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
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
  let startable = false;
  for (const { id, program } of q.workspaceAgents?.(workspaceId) ?? []) {
    if (program === null || off.includes("agent-provider:" + id)) continue;
    startable = true;
    const use = yield* agentUseSteps(q, itemId, workspaceId, id as AgentProfile["agent"]);
    if (!use) continue;
    const found: ItemProfiles = {
      profiles: { implementer: use.profile, reviewer: use.profile },
      source: "workspace",
    };
    if (use.signedIn) return found;
    first ??= found;
  }
  return (
    first ??
    (startable
      ? "No installed coding agent has a provider that can pay for this work. Add a provider under Plugins."
      : "Add a coding agent under Plugins.")
  );
}

/* Why: How an agent that a person picked, or that stands in, can work here: as paws.yaml names it,
 * or else with its plan login or a provider's key. One with an account comes before one without. */
export function* agentUseSteps(
  q: db.Q,
  itemId: string,
  workspaceId: string,
  agent: AgentProfile["agent"],
  file?: RepositoryConfig,
): db.Steps<{ profile: AgentProfile; signedIn: boolean } | null> {
  const owner = yield* itemOwnerScopeSteps(q, itemId);
  const { payer } = yield* db.workAccountPolicySteps(q, {
    workspaceId,
    requesterId: owner?.ownerUserId ?? null,
    itemId,
  });
  const required = payer.types[agent];
  const { implementer, reviewer, presets } = file?.agents ?? {};
  const named: AgentProfile[] = [{ implementer, reviewer }, ...Object.values(presets ?? {})]
    .flatMap((profiles) => [profiles.implementer, profiles.reviewer])
    .flatMap((profile) =>
      profile?.agent !== agent ? [] : profile.provider ? profile : { agent, model: null },
    );
  const keys = yield* db.agentKeyUsesSteps(q, workspaceId, agent);
  const all: AgentProfile[] = named.length
    ? named
    : [{ agent, model: null }, ...keys.map((use) => ({ agent, ...use }))];
  const uses: AgentProfile[] = [];
  for (const entry of all) {
    const use = yield* db.withProviderSteps(q, entry);
    const { plan, key } = use.provider
      ? db.providerLogins(q, agent, use.provider)
      : { plan: true, key: false };
    if (payer.workspace || required === "api_key" ? key : plan || (key && !required))
      uses.push(use);
  }
  for (const profile of uses)
    if (!(yield* missingAgentAccountSteps(q, itemId, { implementer: profile, reviewer: profile })))
      return { profile, signedIn: true };
  return uses[0] ? { profile: uses[0], signedIn: false } : null;
}

export function unverifiableModel(agent: string) {
  return isOwnAgent(agent)
    ? null
    : `The runner cannot verify the model for ${agent} during independent review preparation.`;
}

export function* itemAgentWaitSteps(q: db.Q, itemId: string) {
  return (yield* itemAgentSteps(q, itemId))?.reason ?? null;
}

export function* itemPluginProfilesWaitSteps(
  q: db.Q,
  itemId: string,
  profiles: AgentProfiles,
  pinAllowed = false,
): db.Steps<string | null> {
  if (!q.workspaceAgents) return null;
  const workspaceId = (yield* db.itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  if (!workspaceId) return null;
  const roles = ["implementer", "reviewer"] as const;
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
