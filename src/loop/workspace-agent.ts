import { isImplementer, type AgentProfile } from "../config";
import { isResponseTaskMode, type ResponseTaskMode } from "../core";
import { legacyAgent } from "../runner-protocol";
import {
  claimSettingSteps,
  pendingRestartHandoffSteps,
  getRunProfileSteps,
  getRunSteps,
  getTaskModeSteps,
  workspaceAgentProblem,
  getWorkItemSteps,
  itemOwnerScopeRowSteps,
  readSettingSteps,
  workspaceAgentChoiceSteps,
  workspaceAgent,
  type Q,
  type Steps,
} from "../db";

type Selection =
  | { profile: AgentProfile; reason: null }
  | { profile: null; reason: string; retired?: true };

export function* itemAgentSteps(q: Q, itemId: string): Steps<Selection | null> {
  if (!q.workspaceAgents) return null;
  const scope = yield* itemOwnerScopeRowSteps(q, itemId);
  if (!scope?.workspaceId) return { profile: null, reason: "Waiting for the item’s workspace" };
  const workspaceId = scope.workspaceId;
  const key = "item-implementer:" + itemId;
  const { recoveryAgent } = yield* pendingRestartHandoffSteps(q, itemId);
  const runId = (yield* getWorkItemSteps(q, itemId))?.currentRunId;
  const snapshot = runId
    ? ((yield* getRunProfileSteps(q, runId)) as {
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
  const effective = snapshot?.profiles?.implementer?.agent;
  if (!override && effective && !workspaceAgent(q, workspaceId, effective))
    return {
      profile: null,
      ...(effective === "grok" ? { retired: true as const } : {}),
      reason: workspaceAgentProblem(q, workspaceId, effective),
    };
  let saved = yield* readSettingSteps(q, key);
  if (!saved) {
    let selected = override ?? snapshot?.profiles?.implementer;
    if (!selected) {
      const current = yield* workspaceAgentChoiceSteps(q, workspaceId);
      const run = runId ? yield* getRunSteps(q, runId) : null;
      if (run && run.agent !== current.selected?.agent)
        return {
          profile: null,
          ...(run.agent === "grok" ? { retired: true as const } : {}),
          reason: "The saved coding agent profile is missing for " + run.agent,
        };
      if (!current.selected)
        return { profile: null, reason: current.reason ?? "Add a coding agent" };
      selected = current.selected as AgentProfile;
    }
    // Invariant: A queued item must not follow a later change of workspace default.
    const requested = JSON.stringify({ workspaceId, profile: selected });
    saved = (yield* claimSettingSteps(q, key, requested, Date.now()))
      ? requested
      : yield* readSettingSteps(q, key);
  }
  const pin = saved ? (JSON.parse(saved) as { workspaceId: string; profile: AgentProfile }) : null;
  if (!pin || pin.workspaceId !== workspaceId)
    return { profile: null, reason: "Waiting for the item’s workspace" };
  const profile = override ?? pin.profile;
  if (profile.agent === "grok")
    return { profile: null, reason: "Choose a replacement for Grok", retired: true };
  if (!workspaceAgent(q, workspaceId, profile.agent))
    return { profile: null, reason: workspaceAgentProblem(q, workspaceId, profile.agent) };
  return { profile, reason: null };
}

export function unsupportedProviderCommand(agent: string, mode: ResponseTaskMode | "probe") {
  if (legacyAgent(agent)) return null;
  return mode === "probe"
    ? `The runner cannot verify the model for ${agent} during independent review preparation.`
    : `The runner cannot use ${agent} for ${mode} tasks. This plugin supports code tasks only.`;
}

export function* itemAgentWaitSteps(q: Q, itemId: string) {
  const choice = yield* itemAgentSteps(q, itemId);
  if (!choice?.profile || legacyAgent(choice.profile.agent)) return choice?.reason ?? null;
  const mode = yield* getTaskModeSteps(q, itemId);
  return isResponseTaskMode(mode) ? unsupportedProviderCommand(choice.profile.agent, mode) : null;
}
