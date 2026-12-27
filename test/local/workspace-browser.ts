import { eq } from "drizzle-orm";
import { mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createWorkspaceInvite, standaloneWorkspace, type Db } from "../../src/db";
import {
  createWorkspaceAccess,
  WORKSPACE_COOKIE,
  type WorkspaceAccess,
  type WorkspaceAccessOptions,
  workspaceTokenHash,
} from "../../src/workspace";
import { mockGitHubSignInFetch } from "../fixtures/github-sign-in";
import { tempStore } from "../pglite";

const rows = (
  db: Db,
  table: "workspaceSession" | "workspaceOauthRequest" | "workspaceAccessAudit",
) => db.run((q) => q.all(q.orm.select().from(q.t[table])));

export async function probeWorkspaceBrowser(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  mkdirSync(root, { recursive: true });
  const { db, close } = await tempStore();
  const verifiers = new Map<string, string>();
  let access: WorkspaceAccess | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      /* Why: Every simulated person signs in from the same loopback address, and several of their
       * callbacks fail on purpose. A distinct address per request keeps the sign-in rate limits,
       * which have their own tests, out of these checks.
       */
      return (
        (await access?.handle(request, { ip: crypto.randomUUID() })) ??
        new Response("Not found", { status: 404 })
      );
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const accessOptions: WorkspaceAccessOptions = {
    store: db,
    publicUrl: origin,
    clientId: "fixture-client",
    installedOrganization: null,
    setup: { token: async () => "setup", forget: async () => {} },
    githubAttributionClient: { clientId: "fixture-client", clientSecret: "fixture-secret" },
    fetch: (async (input, init) => {
      if (String(input) === "https://github.com/login/oauth/access_token") {
        const body = new URLSearchParams(String(init?.body));
        verifiers.set(body.get("code")!, body.get("code_verifier")!);
      }
      return mockGitHubSignInFetch(input, init);
    }) as typeof fetch,
  };
  access = createWorkspaceAccess(accessOptions);
  async function login(user: string, path = "/auth/github") {
    const start = await fetch(origin + path, { redirect: "manual" });
    const target = new URL(start.headers.get("location")!);
    const loginCookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const callback = `${origin}/auth/github/callback?state=${target.searchParams.get("state")}&code=${user}`;
    const wrongBrowser = await fetch(callback, {
      redirect: "manual",
      headers: { cookie: `__Host-paws-login=${"x".repeat(43)}` },
    });
    const response = await fetch(callback, {
      redirect: "manual",
      headers: { cookie: loginCookie },
    });
    const cookie = response.headers
      .getSetCookie()
      .find((entry) => entry.startsWith(`${WORKSPACE_COOKIE}=`))
      ?.split(";")[0];
    return { target, callback, loginCookie, response, cookie, wrongBrowser };
  }
  try {
    const withoutBootstrap = await login("owner");
    observe(
      "first GitHub visitor cannot claim workspace ownership without the setup link",
      withoutBootstrap.response.status === 403 && (await standaloneWorkspace(db)) === null,
      { status: withoutBootstrap.response.status },
    );
    const owner = await login("owner", "/setup?token=setup");
    const invite = await fetch(origin + "/api/auth/session", {
      headers: { cookie: owner.cookie! },
    });
    const admin = (await invite.json()) as { workspaceId: string; userId: string };
    await createWorkspaceInvite(db, {
      id: "invite",
      workspaceId: admin.workspaceId,
      actorId: admin.userId,
      githubLogin: "member",
      role: "member",
      now: Date.now(),
    });
    const member = await login("member");
    const outsider = await login("outsider");
    const ownerSession = (await (
      await fetch(`${origin}/api/auth/session`, { headers: { cookie: owner.cookie! } })
    ).json()) as {
      userId: string;
      workspaceId: string;
      role: string;
      teamIds: string[];
      csrfToken: string;
    };
    const memberSession = (await (
      await fetch(`${origin}/api/auth/session`, { headers: { cookie: member.cookie! } })
    ).json()) as typeof ownerSession;
    observe(
      "an invited GitHub account joins the admin's workspace as a member",
      owner.response.status === 303 &&
        member.response.status === 303 &&
        ownerSession.userId !== memberSession.userId &&
        ownerSession.workspaceId === memberSession.workspaceId &&
        ownerSession.role === "admin" &&
        memberSession.role === "member",
      {
        owner: { ...ownerSession, csrfToken: "redacted" },
        member: { ...memberSession, csrfToken: "redacted" },
      },
    );
    observe(
      "GitHub OAuth uses PKCE and requests no extra scopes",
      !owner.target.searchParams.has("scope") &&
        owner.target.searchParams.get("code_challenge_method") === "S256" &&
        owner.target.searchParams.get("code_challenge") ===
          createHash("sha256").update(verifiers.get("owner")!).digest("base64url"),
      { challenge: owner.target.searchParams.get("code_challenge_method") },
    );
    observe(
      "OAuth callback state is bound to the browser that began sign-in",
      [owner, member, outsider].every((attempt) => attempt.wrongBrowser.status === 400) &&
        owner.response.status === 303 &&
        member.response.status === 303,
      { wrongBrowser: [owner, member, outsider].map((attempt) => attempt.wrongBrowser.status) },
    );
    observe(
      "an uninvited GitHub user receives no Paws session",
      outsider.response.status === 403 && outsider.cookie === undefined,
      { status: outsider.response.status },
    );
    observe(
      "the invited member and admin join the workspace team",
      memberSession.teamIds.join() === ownerSession.workspaceId &&
        ownerSession.teamIds.join() === ownerSession.workspaceId,
      memberSession.teamIds,
    );
    const replay = await fetch(owner.callback, {
      redirect: "manual",
      headers: { cookie: owner.loginCookie },
    });
    observe("OAuth callback replay is rejected", replay.status === 400, { status: replay.status });
    const pendingStart = await fetch(`${origin}/auth/github`, { redirect: "manual" });
    const pendingTarget = new URL(pendingStart.headers.get("location")!);
    const pendingCookie = pendingStart.headers.get("set-cookie")!.split(";")[0]!;
    const pendingState = pendingTarget.searchParams.get("state")!;
    const pendingRow = await db.run((q) =>
      q.one(
        q.orm
          .select({ verifier: q.t.workspaceOauthRequest.verifier })
          .from(q.t.workspaceOauthRequest)
          .where(eq(q.t.workspaceOauthRequest.stateHash, workspaceTokenHash(pendingState))),
      ),
    );
    access = createWorkspaceAccess(accessOptions);
    const resumed = await fetch(`${origin}/auth/github/callback?state=${pendingState}&code=owner`, {
      redirect: "manual",
      headers: { cookie: pendingCookie },
    });
    observe(
      "pending OAuth survives handler reconstruction without storing a PKCE verifier",
      pendingRow?.verifier === "" &&
        resumed.status === 303 &&
        pendingTarget.searchParams.get("code_challenge") ===
          createHash("sha256").update(verifiers.get("owner")!).digest("base64url"),
      { storedVerifier: pendingRow?.verifier, status: resumed.status },
    );
    const csrfRejected = await fetch(`${origin}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: owner.cookie!, origin },
    });
    observe("session changes require the browser session CSRF token", csrfRejected.status === 403, {
      status: csrfRejected.status,
    });
    const loggedOut = await fetch(`${origin}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: owner.cookie!, origin, "x-paws-csrf": ownerSession.csrfToken },
    });
    const oldCookie = await fetch(`${origin}/api/auth/session`, {
      headers: { cookie: owner.cookie! },
    });
    observe(
      "sign-out invalidates the existing session cookie",
      loggedOut.status === 200 && oldCookie.status === 401,
      { logout: loggedOut.status, oldCookie: oldCookie.status },
    );
    const session = resumed.headers
      .getSetCookie()
      .find((c) => c.startsWith(WORKSPACE_COOKIE + "="))!
      .split(";")[0]!;
    const active = await fetch(origin + "/api/auth/session", { headers: { cookie: session } });
    const { csrfToken } = (await active.json()) as { csrfToken: string };
    const revoked = await fetch(origin + "/api/workspaces/members", {
      method: "PUT",
      headers: {
        origin,
        cookie: session,
        "x-paws-csrf": csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ userId: memberSession.userId, revoked: true }),
    });
    const removed = await fetch(origin + "/api/auth/session", {
      headers: { cookie: member.cookie! },
    });
    const again = await login("member");
    observe(
      "a revoked member loses both their session and access through GitHub",
      revoked.status === 200 &&
        removed.status === 401 &&
        again.response.status === 403 &&
        again.cookie === undefined,
      { revoke: revoked.status, session: removed.status, signIn: again.response.status },
    );
    const persisted =
      JSON.stringify(await rows(db, "workspaceSession")) +
      JSON.stringify(await rows(db, "workspaceOauthRequest"));
    observe(
      "GitHub browser tokens are discarded after identity verification",
      !persisted.includes("ghu_fixture_"),
      { storedHostedToken: persisted.includes("ghu_fixture_") },
    );
  } finally {
    writeFileSync(
      join(root, "audit.json"),
      JSON.stringify(await rows(db, "workspaceAccessAudit"), null, 2),
    );
    await server.stop(true);
    await close();
  }
}
