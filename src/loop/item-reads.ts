import { itemOwnerScopeSteps, itemSignInNeedSteps } from "../runner-placement";
import {
  type AgentUse,
  needsProviderRoute,
  ownerAgentSignInSteps,
  type Q,
  type Steps,
  type WorkItemRecord,
  workAccountPolicySteps,
} from "../db";
import type { AgentProfiles } from "../config";
import type { AgentSignInNeed } from "../core";

export type ProfileRole = "implementer" | "reviewer";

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
  { implementer, reviewer }: AgentProfiles,
  heldFor?: AgentUse,
): Steps<AgentSignInNeed | null> {
  const need = yield* itemSignInNeedSteps(q, itemId, implementer);
  if (need || (implementer.agent === reviewer.agent && implementer.provider === reviewer.provider))
    return need;
  const review = yield* itemSignInNeedSteps(q, itemId, reviewer);
  if (review?.reason === "no-agent-account") return { ...review, forReviews: true };
  // Why: New work may start while its reviewer's sign-in is refused. Work that already waits for that sign-in says so.
  return heldFor?.agent === reviewer.agent && heldFor.provider === reviewer.provider
    ? review
    : null;
}
