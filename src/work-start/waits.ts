import { dashboardPath } from "../dashboard-links";
import { newIssueFact, workIssueSteps, type Q, type Steps } from "../db";
import { newIssueLine } from "../item-phase";

/* Invariant: What work waits for before its agent starts: a step of its own workflow run, or its issue in the tracker. */
export type StartWait = Readonly<{ run: string } | { issue: true }>;

/* Why: Every way to start work says it in the same words. `path` is the page of the run, where a person goes on. */
export type WaitNotice = Readonly<{ message: string; path: string | null }>;

export function waitNotice(waits: StartWait): WaitNotice {
  if ("issue" in waits) return { message: "Paws creates the tracker issue first.", path: null };
  return {
    message: "The work waits for a yes in Paws before the agent starts.",
    path: dashboardPath(`/workflows/runs/${encodeURIComponent(waits.run)}`),
  };
}

/* Why: For a list of work that hasn't started. */
export function* newIssueWaitSteps(
  q: Q,
  itemId: string,
): Steps<{
  newIssue?: { state: "creating" | "lost" | "stopped"; line: string };
}> {
  const fact = newIssueFact(yield* workIssueSteps(q, itemId));
  return fact ? { newIssue: { state: fact.state, line: newIssueLine(fact) } } : {};
}
