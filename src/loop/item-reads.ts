import { itemOwnerScopeSteps } from "../runner-placement";
import {
  ownerAgentSignInSteps,
  ownerHasSignedInAgentAccountSteps,
  type Q,
  type Steps,
  type WorkItemRecord,
  workAccountPolicySteps,
} from "../db";
import type { AgentProfile, AgentProfiles } from "../config";
import type { RunnerSetupNeed } from "../core";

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
  const missing = ({ agent, provider }: AgentProfile) => {
    const type = payer.types[agent];
    return {
      reason: "no-agent-account" as const,
      agent,
      ...(provider ? { provider } : {}),
      ...(type ? { type } : {}),
      ...(payer.workspace ? { workspace: true } : {}),
    };
  };
  const signIn = yield* ownerAgentSignInSteps(q, payer, implementer);
  if (!signIn.signedIn) return missing(implementer);
  if (signIn.expiredLabel)
    return {
      reason: "sign-in-expired",
      agent: implementer.agent,
      ...(implementer.provider ? { provider: implementer.provider } : {}),
      accountLabel: signIn.expiredLabel,
      ...(payer.workspace ? { workspaceKey: true as const } : {}),
    };
  if (
    (reviewer.agent !== implementer.agent || reviewer.provider !== implementer.provider) &&
    !(yield* ownerHasSignedInAgentAccountSteps(q, payer, reviewer))
  )
    return { ...missing(reviewer), forReviews: true };
  return null;
}
