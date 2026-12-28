import type { AgentProfiles } from "../config";
import { RunnerCapacityWait } from "../core";
import {
  agentFacts,
  agentLabel,
  itemOwnerScopeRowSteps,
  workspaceAgent,
  type Q,
  type Steps,
} from "../db";

export class ReviewerNotInstalled extends RunnerCapacityWait {
  constructor(readonly fix: string) {
    super([], undefined, []);
  }
}

export function* assertReviewerInstalledSteps(
  q: Q,
  itemId: string,
  { reviewer }: AgentProfiles,
): Steps<void> {
  const workspaceId = q.workspaceAgents && (yield* itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  if (!workspaceId) return;
  const name = agentLabel(q, reviewer.agent);
  if (workspaceAgent(q, workspaceId, reviewer.agent)) {
    if (agentFacts(q, reviewer.agent)?.review !== null) return;
    throw new ReviewerNotInstalled(
      `the reviewer is set to ${name}, which can't review. Name another reviewer in .agents/paws.yaml.`,
    );
  }
  throw new ReviewerNotInstalled(
    `the reviewer is set to ${name}, which this workspace can't start. Add it under Plugins, or name another reviewer in .agents/paws.yaml.`,
  );
}
