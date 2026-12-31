import type { NeededStage } from "../closeout-spec";
import { RunnerCapacityWait } from "../core";
import { agentLabel, workspacePluginSwitchesSteps, type Q, type Steps } from "../db";
import { runSettingsOf, type PluginInstallation } from "../plugins";
import { pluginSetUpSteps } from "../plugin-settings";
import { checkStage } from "./check-extension";
import { holdText, STAGE_OFF, type VerifyRegistration } from "./verify-stages";

/* Why: Only an admin can fix this. The work waits, keeps its run and goes on by itself once the plugin is ready. */
export class PluginNotReady extends RunnerCapacityWait {
  constructor(text: string) {
    super([], undefined, [], true);
    this.message = text;
  }
}

/* Invariant: The chosen agent is the only plugin whose settings a run stores. An agent without settings, or whose defaults are enough, is ready. */
export function* agentPluginProblemSteps(
  q: Q,
  workspaceId: string,
  agent: string,
  installations: readonly PluginInstallation[],
): Steps<string | null> {
  const installation = installations.find(
    ({ definition }) => definition.kind === "agent-provider" && definition.name === agent,
  );
  if (!installation || !runSettingsOf(installation.definition)) return null;
  const { values, secrets } = yield* pluginSetUpSteps(q, workspaceId, installation);
  return values && secrets.saved === secrets.declared
    ? null
    : `${agentLabel(q, agent)} isn't set up. An admin can finish it under Workspace › Plugins.`;
}

/* Why: Closeout would hold the finished work for the same reason, so the work says it before it costs a machine.
 * Whether a check accepts its settings, and what the work itself must bring, still shows only in Closeout. */
export function* neededStagesProblemSteps(
  q: Q,
  workspaceId: string,
  needed: readonly NeededStage[],
  registrations: readonly VerifyRegistration[],
): Steps<string | null> {
  if (!needed.length) return null;
  const { off } = yield* workspacePluginSwitchesSteps(q, workspaceId);
  for (const { check, stage } of needed) {
    const entry = registrations.find(({ plugin }) => plugin.definition.name === stage);
    if (!entry || checkStage(entry.plugin).phase !== "verify")
      return holdText(
        check,
        stage,
        "which isn't running. An admin can install or fix it under Workspace › Plugins.",
      );
    if (off.includes(`extension:${stage}`)) return holdText(check, stage, STAGE_OFF);
  }
  return null;
}
