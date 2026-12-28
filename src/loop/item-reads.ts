import { itemOwnerScopeSteps } from "../runner-placement";
import {
  type AgentUse,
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
  heldFor?: AgentUse,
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
  const refused = ({ agent, provider }: AgentProfile, accountLabel: string) => ({
    reason: "sign-in-expired" as const,
    agent,
    ...(provider ? { provider } : {}),
    accountLabel,
    ...(payer.workspace ? { workspaceKey: true as const } : {}),
  });
  const signIn = yield* ownerAgentSignInSteps(q, payer, implementer);
  if (!signIn.signedIn) return missing(implementer);
  if (signIn.expiredLabel) return refused(implementer, signIn.expiredLabel);
  if (
    (reviewer.agent !== implementer.agent || reviewer.provider !== implementer.provider) &&
    !(yield* ownerHasSignedInAgentAccountSteps(q, payer, reviewer))
  )
    return { ...missing(reviewer), forReviews: true };
  // Why: New work may start while its reviewer's sign-in is refused. Work that already waits for that sign-in says so.
  if (heldFor?.agent === reviewer.agent && heldFor.provider === reviewer.provider) {
    const { expiredLabel } = yield* ownerAgentSignInSteps(q, payer, reviewer);
    if (expiredLabel) return refused(reviewer, expiredLabel);
  }
  return null;
}
