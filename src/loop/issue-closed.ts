import {
  isTerminalWorkItemState,
  type IssueClosedEvent,
  type IssueClosedOutcome,
  type LinearCommand,
  type WorkItemState,
} from "../core";
import {
  applyLinearCommandSteps,
  commandInstance,
  completeMergedItemSteps,
  emitJobReady,
  getConfirmedRemoteMergeSteps,
  getItemPullRequestSteps,
  getWorkItemSteps,
  issueItemsCreatedBySteps,
  journal,
  pawsWorkInWorkspaceSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { worktreeBranch } from "./sources";
import { deliverStopCommands, type CommandContext } from "./stop-delivery";

/** The one response that completes the session of work whose issue closed in its source. */
export function issueClosedResponse(outcome: IssueClosedOutcome, sourceName: string): string {
  if (outcome === "withdrawn") return `Stopped: Paws was removed from the issue in ${sourceName}.`;
  return outcome === "completed"
    ? "Closed: the issue was completed outside this task."
    : `Closed: the issue was canceled in ${sourceName}.`;
}

export type ClosedIssueTask = {
  itemId: string;
  outcome: "merged" | "cancelled";
};

/**
 * The issue closed in its source. Every work item of that issue that is still open, failed items
 * included, closes too, using only what the event delivered. An item whose own branch has a
 * confirmed merge completes as merged. Any other item is cancelled, its session gets one response
 * that completes it, and the journal says why. Items created after the issue closed belong to a
 * later start and stay. An item in the merge queue without a confirmed merge is cancelled too: the
 * cancel stops its merge job, and the stopped-pull job closes its pull request unless a merge was
 * recorded for it by then. An issue closed as canceled or duplicate closes the item's open pull
 * request in any state, with a comment that says why. A withdrawn issue stops its work and leaves
 * the pull request as it is.
 */
export async function closeClosedIssueTasks(
  store: Db,
  closed: IssueClosedEvent,
  options: {
    notify: (command: LinearCommand) => void;
    interrupt?: (sessionId: string) => Promise<void>;
    now?: () => number;
  },
): Promise<ClosedIssueTask[]> {
  const context: CommandContext = {
    self: commandInstance(store),
    notifications: { ready: false },
  };
  const now = options.now?.() ?? Date.now();
  const { sourceName } = closed.issue;
  const response = issueClosedResponse(closed.outcome, sourceName);
  const why =
    closed.outcome === "withdrawn"
      ? `Paws was removed from its ${sourceName} issue`
      : `its ${sourceName} issue moved to ${closed.outcome === "completed" ? "Done" : "Canceled"}`;
  const commands: LinearCommand[] = [];
  const sessions = new Set<string>();
  const results = await store.transaction(function* (q) {
    const outcomes: ClosedIssueTask[] = [];
    for (const row of yield* openIssueTasksSteps(q, closed)) {
      const label = `item ${row.identifier}`;
      if (
        row.state === "merge_queue" &&
        (yield* getConfirmedRemoteMergeSteps(q, row.id)) !== null
      ) {
        if ((yield* completeMergedItemSteps(q, { itemId: row.id, now })) !== null) {
          journal(`${label} merged: ${why}`);
          outcomes.push({ itemId: row.id, outcome: "merged" });
          continue;
        }
      }
      const command: LinearCommand = {
        type: "cancel",
        itemId: row.id,
        source: "linear",
        requestedAt: now,
      };
      const result =
        closed.outcome === "cancelled"
          ? yield* cancelWithPullSteps(q, command, now, context, sourceName)
          : yield* applyLinearCommandSteps(
              q,
              command,
              now,
              response,
              {},
              context.self,
              context.notifications,
            );
      if (result.deferred) continue;
      if (!result.applied) throw new Error(`Could not close ${sourceName} task ${row.id}`);
      journal(`${label} cancelled: ${why} outside this task`);
      commands.push(command);
      if (row.sessionKey !== null) sessions.add(row.sessionKey);
      outcomes.push({ itemId: row.id, outcome: "cancelled" });
    }
    return outcomes;
  });
  if (context.notifications.ready) emitJobReady(store);
  await deliverStopCommands(store, commands, sessions, options);
  return results;
}

/** The cancel for an issue canceled in its source: it closes the pull request and says so. */
function* cancelWithPullSteps(
  q: Q,
  command: LinearCommand,
  now: number,
  context: CommandContext,
  sourceName: string,
): Steps<{ applied: boolean; deferred?: boolean }> {
  const item = yield* getWorkItemSteps(q, command.itemId);
  const pull = yield* getItemPullRequestSteps(q, command.itemId);
  if (item === null) return { applied: false };
  const key = item.issue?.key ?? item.linearIdentifier;
  const comment = `Closed because ${key} was canceled in ${sourceName}. The branch \`${worktreeBranch(item)}\` is kept.`;
  return pull === null
    ? yield* applyLinearCommandSteps(
        q,
        command,
        now,
        issueClosedResponse("cancelled", sourceName),
        { closePullRequest: { comment } },
        context.self,
        context.notifications,
      )
    : yield* applyLinearCommandSteps(
        q,
        command,
        now,
        `Canceled in ${sourceName}. PR #${pull.pullNumber} was closed; the branch is kept.`,
        { closePullRequest: { comment }, responseOnly: true },
        context.self,
        context.notifications,
      );
}

function* openIssueTasksSteps(
  q: Q,
  closed: IssueClosedEvent,
): Steps<{ id: string; identifier: string; state: WorkItemState; sessionKey: string | null }[]> {
  const { issue } = closed;
  const open = (yield* issueItemsCreatedBySteps(
    q,
    { provider: issue.source, externalId: issue.externalId },
    closed.closedAtMs,
  ))
    .map((row) => ({ ...row, state: row.state as WorkItemState }))
    .filter(
      (row) =>
        !isTerminalWorkItemState(row.state) &&
        (issue.organizationId === null ||
          row.organizationId === null ||
          row.organizationId === issue.organizationId),
    );
  if (issue.workspaceId === undefined) return open;
  const own = [];
  for (const row of open)
    if (row.sessionKey !== null || (yield* pawsWorkInWorkspaceSteps(q, row.id, issue.workspaceId)))
      own.push(row);
  return own;
}
