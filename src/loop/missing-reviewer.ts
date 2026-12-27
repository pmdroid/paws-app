import type { AgentProfiles } from "../config";
import { RunnerCapacityWait } from "../core";
import { itemOwnerScopeRowSteps, runnerAgentName, workspaceAgent, type Q, type Steps } from "../db";

export class ReviewerNotInstalled extends RunnerCapacityWait {
  constructor(readonly fix: string) {
    super([], undefined, []);
  }
}

export function* assertReviewerInstalledSteps(
  q: Q,
  itemId: string,
  { reviewer, reviewerFallback }: AgentProfiles,
): Steps<void> {
  const workspaceId = q.workspaceAgents && (yield* itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  if (!workspaceId) return;
  const agents = reviewerFallback ? [reviewer.agent, reviewerFallback.agent] : [reviewer.agent];
  if (agents.some((agent) => workspaceAgent(q, workspaceId, agent))) return;
  const names = agents.map(runnerAgentName).join(" or ");
  throw new ReviewerNotInstalled(
    `the reviewer is set to ${names}, which this workspace can't start. Add it under Plugins, or choose another one: set PAWS_DEFAULT_REVIEWER_AGENT and restart Paws, or set the reviewer in .agents/paws.yaml.`,
  );
}
