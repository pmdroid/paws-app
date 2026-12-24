import assert from "node:assert/strict";
import { join } from "node:path";
import { createWorkspaceInvite, type Db } from "../src/db";
import { createWorkspaceAccess, WORKSPACE_COOKIE } from "../src/workspace";
export const ORIGIN = "http://127.0.0.1:8787";
const SETUP_TOKEN = "fixture-setup-token";

export async function githubSignIn(db: Db, root: string) {
  let setupToken: string | null = SETUP_TOKEN;
  let nextUser = { id: 1, login: "first-admin" };
  const access = createWorkspaceAccess({
    store: db,
    publicUrl: ORIGIN,
    clientId: "",
    installedOrganization: null,
    secretsDir: join(root, "secrets"),
    githubAttributionClient: { clientId: "app-client", clientSecret: "fixture-secret" },
    setup: {
      token: async () => setupToken,
      forget: async () => {
        setupToken = null;
      },
    },
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://github.com/login/oauth/access_token")
        return Response.json({ access_token: "ghu_fixture", scope: "", token_type: "bearer" });
      if (url.href === "https://api.github.com/user")
        return Response.json({ ...nextUser, type: "User", name: nextUser.login });
      throw new Error(`Unexpected request to ${url.href}`);
    }) as typeof fetch,
  });
  async function signIn(path: string, id: number, login: string) {
    nextUser = { id, login };
    const start = await access.handle(new Request(ORIGIN + path));
    assert(start?.status === 303);
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const response = await access.handle(
      new Request(ORIGIN + "/auth/github/callback?state=" + state + "&code=fixture", {
        headers: { cookie },
      }),
    );
    const sessionCookie = response?.headers
      .getSetCookie()
      .find((c) => c.startsWith(WORKSPACE_COOKIE + "="));
    assert(sessionCookie);
    const session = await access.authenticate(
      new Request(ORIGIN, { headers: { cookie: sessionCookie.split(";")[0]! } }),
    );
    assert(session);
    return session.principal;
  }
  const principal = await signIn("/setup?token=" + SETUP_TOKEN, 1, "first-admin");
  const { workspaceId, userId: actorId } = principal;
  await createWorkspaceInvite(db, {
    id: "fixture",
    workspaceId,
    actorId,
    githubLogin: "invited-dev",
    role: "member",
    now: Date.now(),
  });
  const member = await signIn("/auth/github", 2, "invited-dev");
  return { principal, member };
}
