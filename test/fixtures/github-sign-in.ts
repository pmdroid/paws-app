import {
  claimStandaloneWorkspace,
  createWorkspaceInvite,
  replaceWorkspaceRepositories,
  signInWithGitHub,
  standaloneTeamId,
  type Db,
} from "../../src/db";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../../src/workspace";

const owner = { id: 1234, login: "owner", name: "Fixture owner", email: "owner@example.invalid" };
const member = {
  id: 1235,
  login: "member",
  name: "Fixture member",
  email: "member@example.invalid",
};
const outsider = { id: 1236, login: "outsider", name: "Outsider" };

export const mockGitHubSignInFetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://github.com/login/oauth/access_token") {
      const code = new URLSearchParams(String(init?.body)).get("code");
      return Response.json({ access_token: "ghu_fixture_" + code, scope: "" });
    }
    if (url === "https://api.github.com/user") {
      const token = new Headers(init?.headers).get("authorization");
      const account = [owner, member, outsider].find(
        ({ login }) => token === "Bearer ghu_fixture_" + login,
      );
      if (account) return Response.json({ ...account, type: "User" });
    }
    throw new Error("Unexpected GitHub fixture request");
  },
  { preconnect: () => undefined },
);

export async function seedGitHubWorkspace(db: Db) {
  const now = Date.now();
  const { workspace, userId } = await claimStandaloneWorkspace(db, {
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, null, now)),
    workspaceId: workspaceId(),
    name: "Paws verification",
    github: owner,
    newUserId: workspaceId(),
    now,
  });
  const admin = { workspaceId: workspace.id, actorId: userId, now };
  await createWorkspaceInvite(db, {
    ...admin,
    id: workspaceId(),
    githubLogin: member.login,
    role: "member",
  });
  const invited = await signInWithGitHub(db, {
    workspaceId: workspace.id,
    github: member,
    newUserId: workspaceId(),
    now,
  });
  if (invited.outcome !== "signed-in") throw new Error("Fixture member could not sign in.");
  await replaceWorkspaceRepositories(db, {
    ...admin,
    repositories: [{ repository: "fixture/repo", teamId: standaloneTeamId(workspace.id) }],
  });
  return { workspace, userId, memberId: invited.userId };
}
