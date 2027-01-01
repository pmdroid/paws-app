import {
  agentListsSteps,
  latestItemIssueVmsSteps,
  runnerAgentReportsSteps,
  runnerStandingsSteps,
  syncSteps,
  type Q,
  type Steps,
} from "../db";
import { issueVmAgentSteps } from "./agent-ready";
import { issueVmPhaseSteps, type IssueVmPhase } from "./phase";

/* Invariant: Where the issue VM of each item is, in a fixed number of queries. An item without one isn't in the answer. */
export function* itemIssueVmPhasesSteps(
  q: Q,
  itemIds: readonly string[],
  now: number,
): Steps<Map<string, IssueVmPhase>> {
  const vms = yield* latestItemIssueVmsSteps(q, itemIds);
  const runnerIds = vms.flatMap(({ runnerId }) => runnerId ?? []);
  const runners = yield* runnerStandingsSteps(q, runnerIds);
  const report = yield* runnerAgentReportsSteps(q, runnerIds);
  const lists = yield* agentListsSteps(
    q,
    vms.flatMap(({ agentsSha256 }) => agentsSha256 ?? []),
  );
  const agents = {
    list: (_: Q, sha256: string) => syncSteps(() => lists.get(sha256) ?? []),
    report: (_: Q, runnerId: string, agent: string, targetId?: string) =>
      syncSteps(() => report(runnerId, agent, targetId)),
  };
  const phases = new Map<string, IssueVmPhase>();
  for (const vm of vms) {
    const phase = yield* issueVmPhaseSteps(q, vm, now, undefined, {
      runner: (_, runnerId) => syncSteps(() => runners.get(runnerId) ?? null),
      agent: (read, one) => issueVmAgentSteps(read, one, agents),
    });
    if (phase && vm.itemId) phases.set(vm.itemId, phase);
  }
  return phases;
}
