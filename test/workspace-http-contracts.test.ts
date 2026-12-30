import { expect, test } from "bun:test";
import { workspaceContracts as routes } from "../src/workspace";
import { send } from "../src/http-contract";
const workspace = { id: "1", name: "Example", role: "member" };
const member = {
  ...workspace,
  email: "a@example.test",
  active: 1,
  revokedAt: null,
  revokedBy: null,
  revokedByName: null,
  lastSignInAt: 1,
  runners: 1,
  openItems: 2,
};
const entry = {
  id: 1,
  actorId: null,
  actorName: null,
  action: "selected",
  subject: "example",
  createdAt: 1,
};
const invite = {
  id: "1",
  githubLogin: "user",
  role: "admin",
  invitedBy: "a",
  invitedByName: "Ada",
  createdAt: 1,
};
const ok = { ok: true };
const denied = { error: "Sign in to Paws.", signIn: "github", configured: true };
for (const [route, body] of [
  [routes.list, { workspaces: [workspace] }],
  [routes.members, { members: [member] }],
  [routes.audit, { entries: [entry], nextBefore: 1 }],
  [routes.repositories, { repositories: [{ repository: "org/repo", teamId: "team" }] }],
  [routes.invites, { invites: [invite] }],
  [routes.decisions, { decisions: [], answers: [] }],
  [routes.decide, { id: "1" }],
  [routes.invite, ok],
  [routes.revoke, ok],
  [routes.select, ok],
  [routes.replace, ok],
  [routes.changeMember, ok],
  [routes.logout, ok],
] as const) {
  test(`${route.method} ${route.path} preserves its data and sign-in hint`, async () => {
    expect(await send(route, 200, body).json()).toEqual(body);
    expect(await send(route, 401, denied).json()).toEqual(denied);
  });
}
