import { itemOwnerScopeSteps } from "../runner-placement";
import {
  getLinearSessionGenerationSteps,
  getTaskModeSteps,
  ownerAgentSignInSteps,
  ownerHasSignedInAgentAccountSteps,
  type Q,
  type Steps,
  type WorkItemRecord,
  workAccountPolicySteps,
} from "../db";
import type { AgentProfiles } from "../config";
import { isResponseTaskMode, type RunnerSetupNeed } from "../core";
import { hasPublishedPullRequestSteps as hasPublishedPullRequestPolicySteps } from "./activity-policy";

export type ProfileRole = "implementer" | "reviewer";
export type MissingAgentAccount = Extract<
  RunnerSetupNeed,
  { reason: "no-agent-account" | "sign-in-expired" }
>;

export function questionSession(item: WorkItemRecord): string {
  return item.sessionId;
}

export function* missingAgentAccountSteps(
  q: Q,
  itemId: string,
  profiles: AgentProfiles,
): Steps<MissingAgentAccount | null> {
  const owner = yield* itemOwnerScopeSteps(q, itemId);
  if (!owner) return null;
  const { payer } = yield* workAccountPolicySteps(q, {
    workspaceId: owner.workspaceId,
    requesterId: owner.ownerUserId,
    itemId,
  });
  const { implementer, reviewer } = profiles;
  const missing = (agent: string) => {
    const type = payer.types[agent];
    return {
      reason: "no-agent-account" as const,
      agent,
      ...(type ? { type } : {}),
      ...(payer.workspace ? { workspace: true } : {}),
    };
  };
  const signIn = yield* ownerAgentSignInSteps(q, payer, implementer.agent);
  if (!signIn.signedIn) return missing(implementer.agent);
  if (signIn.expiredLabel)
    return {
      reason: "sign-in-expired",
      agent: implementer.agent,
      accountLabel: signIn.expiredLabel,
      ...(payer.workspace ? { workspaceKey: true as const } : {}),
    };
  if (
    reviewer.agent !== implementer.agent &&
    !isResponseTaskMode(yield* getTaskModeSteps(q, itemId)) &&
    !(yield* ownerHasSignedInAgentAccountSteps(q, payer, reviewer.agent))
  )
    return { ...missing(reviewer.agent), forReviews: true };
  return null;
}

export function* hasPublishedPullRequestSteps(q: Q, sessionId: string): Steps<boolean> {
  return yield* hasPublishedPullRequestPolicySteps(
    q,
    sessionId,
    yield* getLinearSessionGenerationSteps(q, sessionId),
  );
}
