import { itemOwnerScopeSteps } from "../runner-placement";
import {
  activateLinearItemSteps,
  getAdmissionLabelsSteps,
  getLinearSessionGenerationSteps,
  getWorkItemSteps,
  listItemIdsSteps,
  listWorkItemsSteps,
  ownerExpiredSignInSteps,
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
export type ProfileLabels = Partial<Record<ProfileRole, string>>;

export function activitySession(item: WorkItemRecord): string | null {
  const session = item.sessionKey;
  if (session === null || session.length === 0) return null;
  return session;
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
  if (!(yield* ownerHasSignedInAgentAccountSteps(q, owner, implementer.agent)))
    return { reason: "no-agent-account", agent: implementer.agent };
  const accountLabel = yield* ownerExpiredSignInSteps(q, owner, implementer.agent);
  if (accountLabel) return { reason: "sign-in-expired", agent: implementer.agent, accountLabel };
  if (
    reviewer.agent !== implementer.agent &&
    !(yield* ownerHasSignedInAgentAccountSteps(q, owner, reviewer.agent))
  )
    return { reason: "no-agent-account", agent: reviewer.agent, forReviews: true };
  return null;
}

export function* keptAdmissionLabelsSteps(
  q: Q,
  item: WorkItemRecord,
): Steps<{ labels?: ProfileLabels } | null> {
  const kept = yield* getAdmissionLabelsSteps(q, item.id);
  if (!kept || kept.version !== item.version) return null;
  return kept.labels ? { labels: kept.labels as ProfileLabels } : {};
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
