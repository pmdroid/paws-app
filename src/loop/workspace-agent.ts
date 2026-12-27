import { isImplementer, type AgentProfile, type AgentProfiles } from "../config";
import { isResponseTaskMode, type ResponseTaskMode } from "../core";
import { legacyAgent } from "../runner-protocol";
import * as db from "../db";

type Selection =
  | { profile: AgentProfile; reason: null }
  | { profile: null; reason: string; retired?: boolean };

export function* itemAgentSteps(q: db.Q, itemId: string): db.Steps<Selection | null> {
  if (!q.workspaceAgents) return null;
  const workspaceId = (yield* db.itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  if (!workspaceId) return { profile: null, reason: "Waiting for the item’s workspace" };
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
  const unavailable = (
    agent: string,
    reason = db.workspaceAgentProblem(q, workspaceId, agent),
  ) => ({
    profile: null,
    retired: agent === "grok",
    reason,
  });
  const effective = snapshot?.profiles?.implementer?.agent;
  if (!override && effective && !db.workspaceAgent(q, workspaceId, effective))
    return unavailable(effective);
  let saved = yield* db.readSettingSteps(q, key);
  if (!saved) {
    // Invariant: The first selection and a workspace switch must agree which happened first.
    const pinned = yield* q.transaction(function* (tx): db.Steps<Selection | string | null> {
      yield* db.lockWorkspacePluginSwitchesSteps(tx, workspaceId);
      const existing = yield* db.readSettingSteps(tx, key);
      if (existing) return existing;
      let selected = override ?? snapshot?.profiles?.implementer;
      if (!selected) {
        const current = yield* db.workspaceAgentChoiceSteps(tx, workspaceId);
        const run = runId ? yield* db.getRunSteps(tx, runId) : null;
        if (run && run.agent !== current.selected?.agent)
          return unavailable(
            run.agent,
            "The saved coding agent profile is missing for " + run.agent,
          );
        if (!current.selected)
          return { profile: null, reason: current.reason ?? "Add a coding agent" };
        selected = current.selected as AgentProfile;
        yield* db.keepOnlyAgentSteps(tx, workspaceId, current.selected, Date.now());
      }
      // Invariant: A queued item must not follow a later change of workspace default.
      const offAtPin = (yield* db.workspacePluginSwitchesSteps(tx, workspaceId)).off;
      const requested = JSON.stringify({ workspaceId, profile: selected, offAtPin });
      return (yield* db.claimSettingSteps(tx, key, requested, Date.now()))
        ? requested
        : yield* db.readSettingSteps(tx, key);
    });
    if (typeof pinned === "object" && pinned !== null) return pinned;
    saved = pinned;
  }
  const pin = saved ? (JSON.parse(saved) as { workspaceId: string; profile: AgentProfile }) : null;
  if (!pin || pin.workspaceId !== workspaceId)
    return { profile: null, reason: "Waiting for the item’s workspace" };
  const profile = override ?? pin.profile;
  if (profile.agent === "grok" || !db.workspaceAgent(q, workspaceId, profile.agent))
    return unavailable(profile.agent);
  return { profile, reason: null };
}

export function unsupportedProviderCommand(agent: string, mode: ResponseTaskMode | "probe") {
  if (legacyAgent(agent)) return null;
  return mode === "probe"
    ? `The runner cannot verify the model for ${agent} during independent review preparation.`
    : `The runner cannot use ${agent} for ${mode} tasks. This plugin supports code tasks only.`;
}

export function* itemAgentWaitSteps(q: db.Q, itemId: string) {
  const choice = yield* itemAgentSteps(q, itemId);
  if (!choice?.profile || legacyAgent(choice.profile.agent)) return choice?.reason ?? null;
  const mode = yield* db.getTaskModeSteps(q, itemId);
  return isResponseTaskMode(mode) ? unsupportedProviderCommand(choice.profile.agent, mode) : null;
}

export function* itemPluginProfilesWaitSteps(q: db.Q, itemId: string, profiles: AgentProfiles) {
  if (!q.workspaceAgents || (yield* db.getWorkItemSteps(q, itemId))?.currentRunId) return null;
  const workspaceId = (yield* db.itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  if (!workspaceId) return null;
  for (const role of ["implementer", "reviewer", "reviewerFallback"] as const) {
    const agent = profiles[role]?.agent;
    if (agent && (yield* db.itemWorkspaceAgentOffSteps(q, itemId, workspaceId, agent)))
      return (
        agent +
        " is off for this workspace. Choose an enabled " +
        (role === "reviewerFallback" ? "reviewer fallback" : role) +
        " or turn this plugin on."
      );
  }
  return null;
}
