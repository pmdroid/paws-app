import {
  workspaceMemberUsable,
  listWorkspaceMembersSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { isWorkspaceAdmin } from "../workspace";

export type TeamScope = { workspaceId: string; teamId: string };

export async function workspaceAdministratorNames(
  store: Db,
  workspaceId: string,
): Promise<string[]> {
  return (await store.run((q) => listWorkspaceMembersSteps(q, workspaceId)))
    .filter((member) => workspaceMemberUsable(member) && isWorkspaceAdmin(member.role))
    .map((member) => member.name);
}

export function* issueTeamNameSteps(q: Q, item: WorkItemRecord): Steps<string> {
  return item.teamName?.trim() || "this team";
}
