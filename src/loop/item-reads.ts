import { itemOwnerScopeSteps } from "../runner-placement";
import {
  type AgentUse,
  needsProviderRoute,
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

/* Why: Says whether an agent that reports a refused sign-in worked with a key or with a plan login. */
export function* usesKeySteps(q: Q, itemId: string, use: AgentUse): Steps<boolean> {
  if (needsProviderRoute(q, use)) return true;
  const owner = yield* itemOwnerScopeSteps(q, itemId);
  if (!owner) return false;
  const { payer } = yield* workAccountPolicySteps(q, {
    workspaceId: owner.workspaceId,
    requesterId: owner.ownerUserId,
    itemId,
  });
  return (yield* ownerAgentSignInSteps(q, payer, use)).key;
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
  const refused = ({ agent, provider }: AgentProfile, key: boolean) => ({
    reason: "sign-in-expired" as const,
    agent,
    ...(provider ? { provider } : {}),
    ...(key ? { key: true as const } : {}),
    ...(payer.workspace ? { workspaceKey: true as const } : {}),
  });
  const signIn = yield* ownerAgentSignInSteps(q, payer, implementer);
  if (!signIn.signedIn) return missing(implementer);
  if (signIn.expired) return refused(implementer, signIn.key);
  if (
    (reviewer.agent !== implementer.agent || reviewer.provider !== implementer.provider) &&
    !(yield* ownerHasSignedInAgentAccountSteps(q, payer, reviewer))
  )
    return { ...missing(reviewer), forReviews: true };
  // Why: New work may start while its reviewer's sign-in is refused. Work that already waits for that sign-in says so.
  if (heldFor?.agent === reviewer.agent && heldFor.provider === reviewer.provider) {
    const review = yield* ownerAgentSignInSteps(q, payer, reviewer);
    if (review.expired) return refused(reviewer, review.key);
  }
  return null;
}
