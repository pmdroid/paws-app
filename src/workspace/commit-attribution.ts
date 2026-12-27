import { githubAttribution, startedWorkOwnerSteps, type Db } from "../db";

export { startedWorkCredit as delegatorCommitCredit } from "../db";

export async function delegatorPullRequestToken(
  store: Db,
  itemId: string,
  userToken: (workspaceId: string, userId: string) => Promise<string | null>,
): Promise<{ login: string; token: string } | null> {
  const member = await store.run((q) => startedWorkOwnerSteps(q, itemId));
  if (!member) return null;
  const identity = await githubAttribution(store, member.workspaceId, member.userId);
  const token = identity && (await userToken(member.workspaceId, member.userId));
  return identity && token ? { login: identity.login, token } : null;
}
