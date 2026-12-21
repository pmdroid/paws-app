import { itemOwnerScopeSteps } from "../runner-placement";
import {
  activateLinearItemSteps,
  getLinearSessionGenerationSteps,
  getWorkItemSteps,
  listItemIdsSteps,
  listWorkItemsSteps,
  ownerAgentSignInSteps,
  ownerHasSignedInAgentAccountSteps,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import type { AgentProfiles } from "../config";
import { IN_FLIGHT_ITEM_STATES, type RunnerSetupNeed } from "../core";
import { hasPublishedPullRequestSteps as hasPublishedPullRequestPolicySteps } from "./activity-policy";

export type ProfileRole = "implementer" | "reviewer";
export type MissingAgentAccount = Extract<
  RunnerSetupNeed,
  { reason: "no-agent-account" | "sign-in-expired" }
>;

export function activitySession(item: WorkItemRecord): string | null {
  const session = item.sessionKey;
  if (session === null || session.length === 0) return null;
  return session;
}

/**
 * The session a question about the item is asked under: its Linear session, or, for work with no
 * Linear issue, its Paws session, where the question shows on the Paws session page. Null for
 * work from Linear that has lost its Linear session.
 */
export function questionSession(item: WorkItemRecord): string | null {
  return activitySession(item) ?? (item.linearIssueId === null ? item.sessionId : null);
}

export function* itemSessionSteps(q: Q, itemId: string): Steps<string | null> {
  const item = yield* getWorkItemSteps(q, itemId);
  return item ? activitySession(item) : null;
}

export function* missingAgentAccountSteps(
  q: Q,
  itemId: string,
  profiles: AgentProfiles,
): Steps<MissingAgentAccount | null> {
  const owner = yield* itemOwnerScopeSteps(q, itemId);
  if (!owner) return null;
  const { implementer, reviewer } = profiles;
  const signIn = yield* ownerAgentSignInSteps(q, owner, implementer.agent);
  if (!signIn.signedIn) return { reason: "no-agent-account", agent: implementer.agent };
  if (signIn.expiredLabel)
    return {
      reason: "sign-in-expired",
      agent: implementer.agent,
      accountLabel: signIn.expiredLabel,
    };
  if (
    reviewer.agent !== implementer.agent &&
    !(yield* ownerHasSignedInAgentAccountSteps(q, owner, reviewer.agent))
  )
    return { reason: "no-agent-account", agent: reviewer.agent, forReviews: true };
  return null;
}

export function* hasPublishedPullRequestSteps(q: Q, sessionId: string): Steps<boolean> {
  return yield* hasPublishedPullRequestPolicySteps(
    q,
    sessionId,
    yield* getLinearSessionGenerationSteps(q, sessionId),
  );
}

export function* assignSessionSteps(q: Q, delegationId: string, sessionId: string): Steps<void> {
  const items = yield* delegationItemsSteps(q, delegationId);
  const item =
    items.find((entry) => (IN_FLIGHT_ITEM_STATES as readonly string[]).includes(entry.state)) ??
    items.find((entry) => entry.state === "queued");
  if (item) yield* activateLinearItemSteps(q, sessionId, item.id);
}

export function* itemsForSessionSteps(q: Q, sessionId: string): Steps<WorkItemRecord[]> {
  return (yield* allItemsSteps(q)).filter((item) => item.sessionKey === sessionId);
}

export function* allItemsSteps(q: Q, includeArchived = false): Steps<WorkItemRecord[]> {
  const items = yield* listWorkItemsSteps(q);
  if (includeArchived) return items;
  const present = new Set(yield* listItemIdsSteps(q, false));
  return items.filter((item) => present.has(item.id));
}

export function* delegationItemsSteps(q: Q, delegationId: string): Steps<WorkItemRecord[]> {
  const items = (yield* allItemsSteps(q)).filter((item) => item.delegationId === delegationId);
  return items.sort((left, right) => left.position - right.position);
}
