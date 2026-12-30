import type { RunAgentOptions } from "../acp";
import {
  workStartSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";

export type HostTools = NonNullable<RunAgentOptions["hostTools"]>;

export const unavailableHostTool = (name: string) => ({
  text: `Unknown tool ${name}.`,
  isError: true,
});

/* Security: Notebooks and other repositories open only with the access of the person who started the work. */
export function* workStarterSteps(
  q: Q,
  item: WorkItemRecord,
  requireStart = false,
): Steps<{ workspaceId: string; userId: string } | null> {
  const start = yield* workStartSteps(q, item.id);
  const userId = start?.startedBy ?? (requireStart ? null : start?.proposedBy);
  if (!start || !userId) return null;
  const member = yield* workspaceMemberSteps(q, start.workspaceId, userId);
  return workspaceMemberUsable(member) ? { workspaceId: start.workspaceId, userId } : null;
}
