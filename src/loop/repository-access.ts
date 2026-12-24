import { legacySessionTeam } from "./linear-routing";
import {
  sessionIssueTeamNameSteps,
  teamRepositoryAllowedSteps,
  workspaceMemberUsable,
  listWorkspaceMembersSteps,
  listWorkspaceRepositoriesSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { isWorkspaceAdmin } from "../workspace";
import {
  noRepositoryDenial,
  notTeamMemberDenial,
  unmappedRepositoryDenial,
  type GitHubDenial,
} from "./github-integration";

export type TeamScope = { workspaceId: string; teamId: string };

export async function teamRepositoryDenial(
  store: Db,
  item: WorkItemRecord,
  scope: TeamScope,
  repository: { owner: string; repo: string },
): Promise<GitHubDenial | null> {
  const name = `${repository.owner}/${repository.repo}`;
  if (
    await store.run((q) =>
      teamRepositoryAllowedSteps(q, scope.workspaceId, scope.teamId, name.toLowerCase()),
    )
  )
    return null;
  const team = await store.run((q) => issueTeamNameSteps(q, item));
  const linked = (
    await store.run((q) => listWorkspaceRepositoriesSteps(q, scope.workspaceId))
  ).some((entry) => entry.teamId === scope.teamId);
  return linked
    ? unmappedRepositoryDenial(name, team)
    : noRepositoryDenial(team, await workspaceAdministratorNames(store, scope.workspaceId));
}

export function* teamMemberDenialSteps(q: Q, item: WorkItemRecord): Steps<GitHubDenial> {
  return notTeamMemberDenial(yield* issueTeamNameSteps(q, item));
}

export async function workspaceAdministratorNames(
  store: Db,
  workspaceId: string,
): Promise<string[]> {
  return (await store.run((q) => listWorkspaceMembersSteps(q, workspaceId)))
    .filter((member) => workspaceMemberUsable(member) && isWorkspaceAdmin(member.role))
    .map((member) => member.name);
}

export function* issueTeamNameSteps(q: Q, item: WorkItemRecord): Steps<string> {
  const stored = item.sessionKey ? yield* sessionIssueTeamNameSteps(q, item.sessionKey) : undefined;
  if (typeof stored === "string" && stored.trim() !== "") return stored.trim();
  return item.teamName?.trim() || legacySessionTeam(item.linearIdentifier);
}
