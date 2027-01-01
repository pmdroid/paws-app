import { sameModel } from "../core";
import type { AgentProfiles } from "../config";
import { answeredItemQuestionSteps, type Q } from "../db";

export const AGENT_HUNG_REASON = "agent_hung";
export const AGENT_HUNG_RETRY = "Retry";
export const AGENT_HUNG_STOP = "Stop";

export const MISSING_MODEL_REASON = "missing_model:";
export const missingModelReason = (role: string, agent: string, model: string) =>
  `${MISSING_MODEL_REASON}${role}:${agent}:${model}`;

export function* applyModelAnswersSteps(q: Q, itemId: string, profiles: AgentProfiles) {
  for (const role of ["implementer", "reviewer"] as const) {
    const profile = profiles[role];
    let model = profile.model;
    const seen = new Set<string>();
    while (model && !seen.has(model)) {
      seen.add(model);
      const answer = yield* answeredItemQuestionSteps(
        q,
        itemId,
        missingModelReason(role, profile.agent, model),
      );
      if (!answer || answer === "Retry") break;
      model = answer;
    }
    if (model !== profile.model) profiles[role] = { ...profile, model };
  }
  return profiles;
}

export type ReviewerRunner = { agent: string; catalog: string | null };

export function reviewerModelAlternatives(
  implementation: string,
  runners: readonly ReviewerRunner[],
  unsupported: readonly { agent: string; model: string }[],
): string[] {
  const refused = new Set(unsupported.map(({ agent, model }) => `${agent} ${model}`));
  const choices = new Set<string>();
  for (const { agent, catalog } of runners)
    for (const { id } of (JSON.parse(catalog ?? "{}") as { models?: { id: string }[] }).models ??
      [])
      if (!["default", "auto"].includes(id) && !sameModel(implementation, id))
        choices.add(`${agent} ${id}`);
  return [...choices].filter((choice) => !refused.has(choice));
}
