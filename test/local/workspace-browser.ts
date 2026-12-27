import "../linear-engine";
import { eq } from "drizzle-orm";
import { mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  MEMBERSHIP_BACKSTOP_MS,
  syncWorkspaceMember,
  workspaceForOrganization,
  workspaceMember,
  type Db,
} from "../../src/db";
import { createLinearMembershipReads } from "../../src/linear";
import {
  createWorkspaceAccess,
  issueWorkspaceBootstrap,
  WORKSPACE_COOKIE,
  type WorkspaceAccess,
  type WorkspaceAccessOptions,
  workspaceTokenHash,
} from "../../src/workspace";
import { withLinearSignIn } from "../linear-browser-sign-in";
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
  let now = Date.now();
  let active = true;
  let guest = false;
  let membershipFailure = false;
  const requests: unknown[] = [];
  const membershipReads = createLinearMembershipReads({
    async query(query, variables) {
      requests.push({ query, variables });
      if (membershipFailure) throw new Error("Linear unavailable");
      const cursor = variables?.["after"];
      return {
        viewer: { app: true, organization: { id: "org" } },
        user: {
          id: variables?.["id"],
          active,
          guest,
          admin: false,
          organization: { id: "org" },
          teams: {
            nodes: [{ id: cursor === null ? "team-a" : "team-b" }],
            pageInfo: { hasNextPage: cursor === null, endCursor: cursor === null ? "next" : null },
          },
        },
      };
    },
  });
  let membershipBarrier: { entered: () => void; wait: Promise<void> } | undefined;
  let membershipDelayMs = 0;
  const memberships = {
    ...membershipReads,
    async member(...args: Parameters<typeof membershipReads.member>) {
      const identity = await membershipReads.member(...args);
      now += membershipDelayMs;
      membershipDelayMs = 0;
      const barrier = membershipBarrier;
      if (barrier !== undefined) {
        membershipBarrier = undefined;
        barrier.entered();
        await barrier.wait;
      }
      return identity;
    },
  };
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
    installedOrganization: { id: "org", name: "Workspace" },
    memberships,
    now: () => now,
    fetch: (async (input, init) => {
      const url = String(input);
      if (url === "https://api.linear.app/oauth/token") {
        const body = new URLSearchParams(String(init?.body));
        requests.push({ tokenRequest: Object.fromEntries(body) });
        return Response.json({
          access_token: `fixture-token-${body.get("code")}`,
          refresh_token: "discard-this-fixture-token",
        });
      }
      if (url !== "https://api.linear.app/graphql") throw new Error("Unexpected hosted request");
      const token = new Headers(init?.headers).get("authorization") ?? "";
      const user = token.endsWith("owner")
        ? "owner"
        : token.endsWith("outsider")
          ? "outsider"
          : token.endsWith("guest")
            ? "guest"
            : "member";
      return Response.json({
        data: {
          viewer: {
            id: user,
            name: user,
            email: `${user}@example.invalid`,
            app: false,
            organization: { id: user === "outsider" ? "other-org" : "org", name: "Workspace" },
          },
        },
      });
    }) as typeof fetch,
  };
  access = createWorkspaceAccess(withLinearSignIn(accessOptions));
  async function login(user: string, bootstrap?: string) {
    const start = await fetch(
      `${origin}/auth/linear`,
      bootstrap === undefined
        ? { redirect: "manual" }
        : {
            method: "POST",
            redirect: "manual",
            headers: { origin, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ bootstrap }),
          },
    );
    const target = new URL(start.headers.get("location")!);
    const loginCookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const callback = `${origin}/auth/linear/callback?state=${target.searchParams.get("state")}&code=${user}`;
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
      "first Linear visitor cannot claim workspace ownership",
      withoutBootstrap.response.status === 403 &&
        (await workspaceForOrganization(db, "org")) === null,
      { status: withoutBootstrap.response.status },
    );
    membershipDelayMs = 1000;
    const owner = await login("owner", await issueWorkspaceBootstrap(db, "org", now));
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
      "operator bootstrap preserves verified owner teams after an advancing-clock membership read",
      ownerSession.teamIds.join() === "team-a,team-b",
      ownerSession.teamIds,
    );
    observe(
      "two Linear users sign in with separate identities in one workspace",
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
      "browser OAuth uses user actor, read scope and PKCE",
      owner.target.searchParams.get("actor") === "user" &&
        owner.target.searchParams.get("scope") === "read" &&
        owner.target.searchParams.get("code_challenge_method") === "S256" &&
        owner.target.searchParams.get("code_challenge") ===
          createHash("sha256")
            .update(
              (
                requests.findLast(
                  (entry) =>
                    typeof entry === "object" &&
                    entry !== null &&
                    "tokenRequest" in entry &&
                    (entry.tokenRequest as Record<string, string>)["code"] === "owner",
                ) as { tokenRequest: Record<string, string> }
              ).tokenRequest["code_verifier"]!,
            )
            .digest("base64url"),
      {
        actor: owner.target.searchParams.get("actor"),
        scope: owner.target.searchParams.get("scope"),
        challenge: owner.target.searchParams.get("code_challenge_method"),
      },
    );
    observe(
      "OAuth callback state is bound to the browser that began sign-in",
      [owner, member, outsider].every((attempt) => attempt.wrongBrowser.status === 400) &&
        owner.response.status === 303 &&
        member.response.status === 303,
      { wrongBrowser: [owner, member, outsider].map((attempt) => attempt.wrongBrowser.status) },
    );
    observe(
      "another Linear organization receives no Paws session",
      outsider.response.status === 403 && outsider.cookie === undefined,
      { status: outsider.response.status },
    );
    observe(
      "verified membership includes teams beyond the first page",
      memberSession.teamIds.join() === "team-a,team-b",
      memberSession.teamIds,
    );
    const replay = await fetch(owner.callback, {
      redirect: "manual",
      headers: { cookie: owner.loginCookie },
    });
    observe("OAuth callback replay is rejected", replay.status === 400, { status: replay.status });
    const pendingStart = await fetch(`${origin}/auth/linear`, { redirect: "manual" });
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
    access = createWorkspaceAccess(withLinearSignIn(accessOptions));
    const resumed = await fetch(`${origin}/auth/linear/callback?state=${pendingState}&code=owner`, {
      redirect: "manual",
      headers: { cookie: pendingCookie },
    });
    const resumedToken = requests.findLast(
      (entry) => typeof entry === "object" && entry !== null && "tokenRequest" in entry,
    ) as { tokenRequest: Record<string, string> };
    observe(
      "pending OAuth survives handler reconstruction without storing a PKCE verifier",
      pendingRow?.verifier === "" &&
        resumed.status === 303 &&
        pendingTarget.searchParams.get("code_challenge") ===
          createHash("sha256")
            .update(resumedToken.tokenRequest["code_verifier"]!)
            .digest("base64url"),
      { storedVerifier: pendingRow?.verifier, status: resumed.status },
    );
    now += MEMBERSHIP_BACKSTOP_MS;
    membershipFailure = true;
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
      "sign-out invalidates the existing session cookie during a Linear outage",
      loggedOut.status === 200 && oldCookie.status === 401,
      { logout: loggedOut.status, oldCookie: oldCookie.status },
    );
    membershipFailure = false;
    now += 1;
    const heldLogin = await login("owner");
    guest = true;
    now += 1;
    const guestLogin = await login("guest");
    const guestError = ((await guestLogin.response.json()) as { error: string }).error;
    const guestRows = (
      await db.run((q) =>
        q.all(
          q.orm.select().from(q.t.workspaceUser).where(eq(q.t.workspaceUser.linearUserId, "guest")),
        ),
      )
    ).length;
    observe(
      "a Linear guest's sign-in is refused and creates no row",
      guestLogin.response.status === 403 &&
        guestError === "Linear guests can't use Paws." &&
        guestLogin.cookie === undefined &&
        guestRows === 0,
      { status: guestLogin.response.status, error: guestError, rows: guestRows },
    );
    const guestAdminLogin = await login("owner");
    const guestAdmin = await workspaceMember(db, ownerSession.workspaceId, ownerSession.userId);
    const heldSession = await fetch(`${origin}/api/auth/session`, {
      headers: { cookie: heldLogin.cookie! },
    });
    observe(
      "an admin who became a Linear guest is refused at sign-in and loses the sessions they hold",
      heldLogin.response.status === 303 &&
        guestAdminLogin.response.status === 403 &&
        guestAdminLogin.cookie === undefined &&
        guestAdmin?.active === false &&
        heldSession.status === 401,
      {
        held: heldLogin.response.status,
        status: guestAdminLogin.response.status,
        active: guestAdmin?.active,
        heldSession: heldSession.status,
      },
    );
    guest = false;
    now += 1;
    const restoredLogin = await login("owner");
    const restoredMember = await workspaceMember(db, ownerSession.workspaceId, ownerSession.userId);
    observe(
      "an admin who is no longer a Linear guest signs in again as admin",
      restoredLogin.response.status === 303 && restoredMember?.role === "admin",
      { restoredRole: restoredMember?.role },
    );
    active = false;
    now += MEMBERSHIP_BACKSTOP_MS;
    const removed = await fetch(`${origin}/api/auth/session`, {
      headers: { cookie: member.cookie! },
    });
    observe(
      "membership removal is enforced at the next request after the backstop",
      removed.status === 401,
      { status: removed.status },
    );
    active = true;
    let releaseMembership!: () => void;
    let membershipEntered!: () => void;
    const membershipStarted = new Promise<void>((resolve) => {
      membershipEntered = resolve;
    });
    membershipBarrier = {
      entered: membershipEntered,
      wait: new Promise<void>((resolve) => {
        releaseMembership = resolve;
      }),
    };
    const racedLogin = login("owner");
    await membershipStarted;
    now += 1;
    await syncWorkspaceMember(db, {
      workspaceId: ownerSession.workspaceId,
      userId: ownerSession.userId,
      role: "member",
      active: false,
      teamIds: [],
      now,
    });
    now += 1;
    releaseMembership();
    const raced = await racedLogin;
    const racedMember = await workspaceMember(db, ownerSession.workspaceId, ownerSession.userId);
    observe(
      "membership removal during browser sign-in cannot be undone by a delayed active response",
      raced.response.status === 400 && raced.cookie === undefined && racedMember?.active === false,
      { status: raced.response.status, active: racedMember?.active },
    );
    const persisted =
      JSON.stringify(await rows(db, "workspaceSession")) +
      JSON.stringify(await rows(db, "workspaceOauthRequest"));
    observe(
      "Linear browser tokens are discarded after identity verification",
      !persisted.includes("fixture-token") && !persisted.includes("discard-this-fixture-token"),
      { storedHostedToken: persisted.includes("fixture-token") },
    );
  } finally {
    writeFileSync(join(root, "requests.json"), JSON.stringify(requests, null, 2));
    writeFileSync(
      join(root, "audit.json"),
      JSON.stringify(await rows(db, "workspaceAccessAudit"), null, 2),
    );
    await server.stop(true);
    await close();
  }
}
