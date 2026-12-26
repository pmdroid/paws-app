import {
  workspaceMemberUsable,
  auditWorkspaceAccessSteps,
  claimStandaloneWorkspace,
  signInWithGitHub,
  standaloneWorkspaceSteps,
  consumeWorkspaceBootstrapSteps,
  countWorkspaceRepositoriesSteps,
  deleteWorkspaceSessionSteps,
  getWorkspaceSteps,
  standaloneTeamId,
  githubAttribution,
  listUserWorkspacesSteps,
  listWorkspaceMembersSteps,
  membershipFresh,
  putWorkspaceUserSteps,
  syncWorkspaceMemberSteps,
  workspaceForOrganizationSteps,
  workspaceLinearMemberSteps,
  workspaceMemberSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { journalCaught } from "../journal";
import { handleDecisions } from "./decisions";
import { createGitHubAttributionLink } from "./github-attribution";
import { LINEAR_GUEST_REFUSAL } from "./eligibility";
import type { WorkspaceAssignments } from "./assignments";
import { linearItem, type AcceptedLinearEvent } from "../linear";
import type { IssueSourceMembers, IssueSourceSignIn } from "../plugins";
import { beginGitHubSignIn, completeGitHubSignIn, GITHUB_SIGN_IN_CALLBACK } from "./github-sign-in";
import { handleWorkspaceInvites } from "./invites";
import { createWorkspaceLinearActions } from "./linear-actions";
import { beginWorkspaceOAuth, completeWorkspaceOAuth } from "./oauth";
import { onboardingPage, type OnboardingReadinessReader } from "./onboarding-page";
import { createRateLimiter, ONBOARDING_RATE_LIMITS, type RateLimiter } from "./rate-limit";
import { handleWorkspaceAdministration, readWorkspaceJson } from "./administration";
import type { WorkspaceMode } from "./mode";
import {
  clearLocalWorkspaceSessionCookie,
  clearWorkspaceSessionCookie,
  issueWorkspaceSession,
  WorkspaceAccessRevoked,
  issueWorkspaceBootstrap,
  requestWorkspaceSession,
  requestedSession,
  sameSecret,
  signedInMemberSteps,
  validWorkspaceCsrf,
  workspaceId,
  workspaceSessionCookie,
  workspaceTokenHash,
} from "./session";
import { dashboardIssuePath, dashboardPath } from "../dashboard-links";

const GITHUB_STEP = "/github";
const GITHUB_SIGN_IN_PATHS = ["/setup", "/auth/github", GITHUB_SIGN_IN_CALLBACK];
const GITHUB_ONLY = "This Paws workspace signs in with GitHub, not Linear.";
const SIGN_IN_UNAVAILABLE = "Linear sign-in is not available right now. Try again later.";
const GITHUB_NOT_CONFIGURED =
  "Ask the Paws operator to configure the GitHub App on the server, then restart Paws.";
const CLEAR_LOGIN_COOKIE = "__Host-paws-login=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0";

export type WorkspaceAccessOptions = {
  store: Db;
  pluginsEnabled?: () => boolean;
  assignments?: WorkspaceAssignments;
  onboardingReadiness?: OnboardingReadinessReader;
  publicUrl: string;
  clientId: string | (() => Promise<string>);
  /* Invariant: Set for a local Paws: one owner and no sign-in. Only `startLocalWorkspaceAccess` sets it. */
  local?: boolean;
  /* Invariant: Null when Paws runs without Linear: people then sign in with GitHub after an invite. */
  installedOrganization: { id: string; name: string } | null;
  memberships?: IssueSourceMembers;
  /* Invariant: Absent when the source can't sign people in right now. Whoever has a session keeps it. */
  signIn?: Pick<IssueSourceSignIn, "start" | "callback">;
  /* Invariant: Without Linear, the setup link that lets the first person create the workspace as its admin. */
  setup?: { token: () => Promise<string | null>; forget: () => Promise<void>; name?: string };
  fetch?: typeof fetch;
  now?: () => number;
  githubAttributionClient?: { clientId: string; clientSecret: string };
  secretsDir?: string;
  interruptItem?: (itemId: string) => Promise<void>;
  onMemberRevoked?: () => Promise<void>;
  verifyTeam?: (id: string, signal: AbortSignal) => Promise<boolean>;
  readTeams?: (signal: AbortSignal) => Promise<{ id: string; name: string; key: string }[]>;
  // Security: Where over-limit counters are reported. Never receives a URL, code, state or cookie.
  log?: (line: string) => void;
  /* Why: Told after a Linear sign-in joins a member to a workspace, so the Linear source plugin can link the Linear account to that member. A failure here never blocks the sign-in. */
  onLinearSignIn?: (
    signIn: Readonly<{
      workspaceId: string;
      userId: string;
      linearUserId: string;
      organizationId: string;
    }>,
  ) => Promise<unknown>;
};

export type WorkspaceClient = {
  ip?: string | null;
};

export function createWorkspaceAccess(options: WorkspaceAccessOptions) {
  const configured = new URL(options.publicUrl);
  if (
    configured.username ||
    configured.password ||
    (configured.protocol !== "https:" &&
      !(
        configured.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(configured.hostname)
      ))
  )
    throw new Error("Paws browser sign-in requires an HTTPS origin.");
  const origin = configured.origin;
  const installed = options.installedOrganization;
  const memberships = options.memberships;
  const source = options.signIn;
  if (installed !== null && memberships === undefined)
    throw new Error("Linear sign-in requires Linear membership reads.");
  const local = options.local === true;
  const signIn = local ? null : installed === null ? "github" : "linear";
  const now = options.now ?? Date.now;
  const { store } = options;
  const clientId = async () =>
    typeof options.clientId === "string" ? options.clientId : options.clientId();
  const memberOf = (workspaceKey: string, userId: string) =>
    store.run((q) => workspaceMemberSteps(q, workspaceKey, userId));
  const workspaceOf = (organizationId: string) =>
    store.run((q) => workspaceForOrganizationSteps(q, organizationId));
  const syncMember = (input: Parameters<typeof syncWorkspaceMemberSteps>[1]) =>
    store.transaction((q) => syncWorkspaceMemberSteps(q, input));
  const userWorkspaces = (userId: string) => store.run((q) => listUserWorkspacesSteps(q, userId));
  const deleteSession = (tokenHash: string) =>
    store.run((q) => deleteWorkspaceSessionSteps(q, tokenHash));
  // Invariant: Without a Linear installation no Linear actor is allowed to do anything.
  const linearActions =
    installed !== null && memberships !== undefined
      ? createWorkspaceLinearActions({
          store: options.store,
          organizationId: installed.id,
          clientId: options.clientId,
          memberships,
          now,
        })
      : {
          authorize: async (_event: AcceptedLinearEvent) => false,
          recheck: async (_event: AcceptedLinearEvent) => false,
          authorizeActor: async (_actor: { id: string; teamId: string | null }) => false,
          // oxlint-disable-next-line require-yield -- no Linear installation, nothing to read
          *recheckActorSteps(_q: Q, _actor: { id: string; teamId: string | null }): Steps<boolean> {
            return false;
          },
        };
  const log = options.log ?? ((line: string) => console.warn(line));
  const limits = {
    startsPerIp: createRateLimiter(ONBOARDING_RATE_LIMITS.startsPerIp, now),
    startsPerLink: createRateLimiter(ONBOARDING_RATE_LIMITS.startsPerLink, now),
    failedCallbacksPerIp: createRateLimiter(ONBOARDING_RATE_LIMITS.failedCallbacksPerIp, now),
  };
  function limited(limiter: RateLimiter, retryAfterSeconds: number): Response {
    log(`Paws rate limit reached: ${limiter.rule.name}`);
    const response = json({ error: "Too many sign-in attempts. Try again later." }, 429);
    response.headers.set("retry-after", String(retryAfterSeconds));
    return response;
  }
  function requireInstalled(workspace: { organizationId: string | null } | null): void {
    if (workspace === null || workspace.organizationId !== (installed?.id ?? null))
      throw new Error("This workspace is not installed.");
  }
  const pending = new Map<string, Promise<void>>();
  async function refresh(
    workspaceKey: string,
    userId: string,
    force = false,
    permitted = false,
  ): Promise<void> {
    const member = await memberOf(workspaceKey, userId);
    requireInstalled(await store.run((q) => getWorkspaceSteps(q, workspaceKey)));
    if (member === null) throw new Error("This workspace is not installed.");
    const observedAt = now();
    if (permitted && member.revokedAt !== null)
      throw new Error("Current permitted workspace membership is required for attribution.");
    if (!force && membershipFresh(member, observedAt)) return;
    const key = `${workspaceKey}:${userId}`;
    let operation = pending.get(key);
    if (force && operation !== undefined) {
      await operation.catch((caughtError1) => {
        journalCaught(caughtError1, "access.refresh", null);
      });
      return refresh(workspaceKey, userId, true, permitted);
    }
    if (operation === undefined && (member.linearUserId === null || installed === null)) {
      // Why: A member who joined by invite has no Linear account. Their access is the admin's invite and any revocation, both already stored, so the check only records the time.
      const stored = member;
      operation = syncMember({
        workspaceId: workspaceKey,
        userId,
        active: stored.active && stored.linearUserId === null,
        role: "member",
        teamIds: stored.teamIds,
        now: observedAt,
      }).then(async (applied) => {
        if (permitted && (!applied || !workspaceMemberUsable(await memberOf(workspaceKey, userId))))
          throw new Error("Current permitted workspace membership is required for attribution.");
      });
      pending.set(key, operation);
    }
    if (operation === undefined) {
      const linearUserId = member.linearUserId!;
      const organizationId = installed!.id;
      operation = memberships!
        .member(organizationId, linearUserId, AbortSignal.timeout(10_000))
        .then(async (identity) => {
          if (identity.userId !== linearUserId || identity.organizationId !== organizationId)
            throw new Error("Linear returned another member.");
          const applied = await syncMember({
            workspaceId: workspaceKey,
            userId,
            active: identity.active && !identity.guest,
            role: "member",
            teamIds: identity.teamIds,
            now: observedAt,
          });
          if (
            permitted &&
            (!applied || !workspaceMemberUsable(await memberOf(workspaceKey, userId)))
          )
            throw new Error("Current permitted Linear membership is required for attribution.");
        });
      pending.set(key, operation);
    }
    try {
      await operation;
    } finally {
      if (pending.get(key) === operation) pending.delete(key);
    }
  }
  const attribution = createGitHubAttributionLink({
    store: options.store,
    origin,
    client: options.githubAttributionClient,
    secretsDir: options.secretsDir,
    refresh: (workspaceKey, userId) => refresh(workspaceKey, userId, true, true),
    fetch: options.fetch,
    now,
  });
  async function refreshMemberships() {
    const workspace =
      installed === null
        ? await store.run(standaloneWorkspaceSteps)
        : await workspaceOf(installed.id);
    if (workspace === null) return;
    for (const member of await store.run((q) => listWorkspaceMembersSteps(q, workspace.id)))
      await refresh(workspace.id, member.id, true);
  }
  async function authenticate(request: Request) {
    if (new URL(request.url).origin !== origin) return null;
    const signedIn = await store.run(function* (q) {
      const found = yield* signedInMemberSteps(q, request, now());
      if (found === null) return null;
      requireInstalled(yield* getWorkspaceSteps(q, found.member.workspaceId));
      return found;
    });
    if (signedIn === null) return null;
    if (membershipFresh(signedIn.member, now())) return requestedSession(signedIn);
    await refresh(signedIn.member.workspaceId, signedIn.member.userId);
    return requestWorkspaceSession(store, request, now());
  }
  async function handle(request: Request, client: WorkspaceClient = {}): Promise<Response | null> {
    const url = new URL(request.url);
    const ip = client.ip || "unknown";
    const path = url.pathname;
    const identityResponse = await attribution.handle(request);
    if (identityResponse) return identityResponse;
    if (
      ![
        "/auth/linear",
        "/auth/linear/callback",
        ...(signIn === "github" ? GITHUB_SIGN_IN_PATHS : []),
        "/api/auth/session",
        "/api/workspaces/audit",
        "/api/workspaces/decisions",
        "/api/auth/logout",
        "/api/workspaces",
        "/api/workspaces/members",
        "/api/workspaces/repositories",
        "/api/workspaces/select",
        "/api/workspaces/invites",
      ].includes(path) &&
      !path.startsWith("/onboard/")
    )
      return null;
    if (
      url.origin !== origin ||
      (request.headers.has("host") &&
        request.headers.get("host")?.toLowerCase() !== url.host.toLowerCase())
    )
      return json({ error: "Use the configured Paws origin." }, 403);
    if (path.startsWith("/onboard/")) {
      const github = path.endsWith(GITHUB_STEP);
      const linkId = path.slice("/onboard/".length, github ? -GITHUB_STEP.length : undefined);
      if (request.method !== (github ? "POST" : "GET"))
        return json({ error: "Method not allowed" }, 405);
      const perIp = limits.startsPerIp.take(ip);
      if (!perIp.allowed) return limited(limits.startsPerIp, perIp.retryAfterSeconds);
      const link = (await options.assignments?.open(linkId)) ?? null;
      if (link === null) return notFound();
      /* Security: A finished link shows only its signed-in creator where the task stands. Anyone
       * else, signed in or not, gets the same 404 as an unknown link and learns nothing.
       */
      const viewer =
        link.state === "done" ? await requestWorkspaceSession(store, request, now()) : null;
      const member =
        link.state === "done" && viewer?.principal.workspaceId === link.workspaceId
          ? await memberOf(link.workspaceId, viewer.principal.userId)
          : null;
      const creator =
        link.state === "done" &&
        workspaceMemberUsable(member) &&
        member.linearUserId === link.actorId
          ? { link, member, viewer: viewer! }
          : null;
      if (github)
        /* Security: The return path comes from the hold this route just verified, never from the
         * request.
         */
        return creator === null
          ? notFound()
          : attribution.startFromPage(request, `/onboard/${creator.link.linkId}`);
      if (creator !== null) {
        const { link: done, member: owner, viewer: signedIn } = creator;
        const credit = await githubAttribution(options.store, done.workspaceId, owner.userId);
        return onboardingPage({
          identifier: done.identifier,
          issueUrl: done.issueUrl,
          teamName: done.teamName,
          member: { name: owner.name, email: owner.email },
          memberOfTeam: owner.teamIds.includes(done.teamId),
          csrfToken: signedIn.session.csrfToken,
          readiness: (await options.onboardingReadiness?.({
            workspaceId: done.workspaceId,
            userId: owner.userId,
            teamId: done.teamId,
            now: now(),
          })) ?? {
            runner: { state: "needed" },
            agents: { claude: "waiting", codex: "waiting" },
          },
          github: credit,
          githubLink:
            credit === null && attribution.configured
              ? {
                  action: `/onboard/${done.linkId}${GITHUB_STEP}`,
                  csrf: signedIn.session.csrfToken,
                }
              : null,
        });
      }
      if (link.state === "done") return notFound();
      if (source === undefined) return json({ error: SIGN_IN_UNAVAILABLE }, 503);
      const perLink = limits.startsPerLink.take(link.link);
      if (!perLink.allowed) return limited(limits.startsPerLink, perLink.retryAfterSeconds);
      return beginWorkspaceOAuth(options.store, {
        signIn: source,
        origin,
        now: now(),
        bootstrap: null,
        assignmentHash: link.hash,
      });
    }
    if (signIn === "github") {
      if (path === "/auth/linear" || path === "/auth/linear/callback")
        return json({ error: GITHUB_ONLY }, 404);
      const github = await githubRoutes(request, url, path, ip);
      if (github !== null) return github;
      return sessionRoutes(request, url, path);
    }
    if (path === "/auth/linear") {
      if (source === undefined) return json({ error: SIGN_IN_UNAVAILABLE }, 503);
      if (!["GET", "POST"].includes(request.method))
        return json({ error: "Method not allowed" }, 405);
      const perIp = limits.startsPerIp.take(ip);
      if (!perIp.allowed) return limited(limits.startsPerIp, perIp.retryAfterSeconds);
      let bootstrap: string | null = null;
      if (request.method === "POST") {
        if (request.headers.get("origin") !== origin) return json({ error: "Forbidden" }, 403);
        if (Number(request.headers.get("content-length") ?? 0) > 4096)
          return json({ error: "Invalid bootstrap grant" }, 400);
        let body: string;
        try {
          body = await smallBody(request);
        } catch (caughtError3) {
          journalCaught(caughtError3, "access.handle.smallBody", null);
          return json({ error: "Invalid bootstrap grant" }, 400);
        }
        bootstrap = new URLSearchParams(body).get("bootstrap");
        if (bootstrap !== null && !/^[A-Za-z0-9_-]{43}$/.test(bootstrap))
          return json({ error: "Invalid bootstrap grant" }, 400);
      }
      if (url.searchParams.has("assignment"))
        return json(
          {
            error:
              "This sign-in link was replaced. Use the latest Sign in to Paws action in Linear.",
          },
          410,
        );
      return beginWorkspaceOAuth(options.store, {
        signIn: source,
        origin,
        now: now(),
        bootstrap,
      });
    }
    if (path === "/auth/linear/callback") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      const failures = limits.failedCallbacksPerIp.check(ip);
      if (!failures.allowed)
        return limited(limits.failedCallbacksPerIp, failures.retryAfterSeconds);
      const response = await callback(request);
      if (response.status !== 303) limits.failedCallbacksPerIp.record(ip);
      return response;
    }
    return sessionRoutes(request, url, path);
  }
  async function callback(request: Request): Promise<Response> {
    if (installed === null || memberships === undefined) return json({ error: GITHUB_ONLY }, 404);
    if (source === undefined) return json({ error: SIGN_IN_UNAVAILABLE }, 503);
    try {
      const result = await completeWorkspaceOAuth(options.store, request, {
        signIn: source,
        origin,
        now: now(),
      });
      if (result.identity.organizationId !== installed.id)
        return json({ error: "This Linear workspace is not installed in Paws." }, 403);
      const observedAt = now();
      const read = () =>
        memberships.member(
          result.identity.organizationId,
          result.identity.userId,
          AbortSignal.timeout(10_000),
        );
      const held =
        result.assignmentHash === null
          ? null
          : ((await options.assignments?.issueIdentifier(result.assignmentHash)) ?? null);
      const identity = await (held === null ? read() : linearItem(held, read));
      if (
        identity.userId !== result.identity.userId ||
        identity.organizationId !== result.identity.organizationId
      )
        return json({ error: "Current Linear membership is required." }, 403);
      if (!identity.active || identity.guest) {
        const known = await workspaceOf(identity.organizationId);
        const linked =
          known &&
          (await store.run((q) => workspaceLinearMemberSteps(q, known.id, identity.userId)));
        if (linked)
          await syncMember({
            workspaceId: known.id,
            userId: linked.userId,
            active: false,
            role: "member",
            teamIds: linked.teamIds,
            now: observedAt,
          });
        return json(
          {
            error: identity.active
              ? LINEAR_GUEST_REFUSAL
              : "Current Linear membership is required.",
          },
          403,
        );
      }
      const user = {
        id: workspaceId(now()),
        linearUserId: result.identity.userId,
        name: result.identity.name,
        email: result.identity.email,
      };
      const userId = await store.run((q) => putWorkspaceUserSteps(q, user));
      let workspace = await workspaceOf(result.identity.organizationId);
      let syncAt = observedAt;
      if (result.bootstrapHash !== null) {
        syncAt = now();
        const claim = {
          id: workspaceId(now()),
          organizationId: result.identity.organizationId,
          name: installed.name,
          tokenHash: result.bootstrapHash,
          userId,
          now: syncAt,
        };
        workspace = await store.transaction((q) => consumeWorkspaceBootstrapSteps(q, claim));
      }
      if (workspace === null) {
        if (!identity.admin)
          return json(
            { error: "A Linear workspace admin must connect this workspace first." },
            403,
          );
        const grant = await issueWorkspaceBootstrap(
          options.store,
          result.identity.organizationId,
          now(),
        );
        const claim = {
          id: workspaceId(now()),
          organizationId: result.identity.organizationId,
          name: installed.name,
          tokenHash: workspaceTokenHash(grant),
          userId,
          now: now(),
        };
        workspace = await store.transaction((q) => consumeWorkspaceBootstrapSteps(q, claim));
      }
      if ((await memberOf(workspace.id, userId))?.revokedAt != null)
        throw new WorkspaceAccessRevoked();
      await syncMember({
        workspaceId: workspace.id,
        userId,
        active: true,
        role: "member",
        teamIds: identity.teamIds,
        now: syncAt,
      });
      if (options.onLinearSignIn)
        await options
          .onLinearSignIn({
            workspaceId: workspace.id,
            userId,
            linearUserId: result.identity.userId,
            organizationId: result.identity.organizationId,
          })
          .catch((error: unknown) => journalCaught(error, "workspaceAccess.onLinearSignIn", null));
      let location = dashboardPath();
      if (result.assignmentHash !== null) {
        if (!options.assignments) throw new Error("Assignment sign-in is unavailable.");
        const completion = await options.assignments.complete(
          result.assignmentHash,
          workspace.id,
          result.identity.userId,
        );
        if (completion.outcome === "other-user") {
          const refusal = page(`This link belongs to ${completion.creatorName}.`, 403);
          refusal.headers.append(
            "set-cookie",
            "__Host-paws-login=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
          );
          return refusal;
        }
        location =
          completion.linkId === null
            ? dashboardIssuePath(completion.identifier)
            : `/onboard/${completion.linkId}`;
      } else await options.assignments?.releaseFor(workspace.id, result.identity.userId);
      const previous = await requestWorkspaceSession(store, request, now());
      if (previous !== null) await deleteSession(previous.session.tokenHash);
      const issued = await issueWorkspaceSession(options.store, {
        userId,
        workspaceId: workspace.id,
        now: now(),
      });
      const headers = new Headers({
        location,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      headers.append("set-cookie", workspaceSessionCookie(issued.token));
      headers.append(
        "set-cookie",
        "__Host-paws-login=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
      );
      return new Response(null, { status: 303, headers });
    } catch (caughtError4) {
      if (caughtError4 instanceof WorkspaceAccessRevoked) {
        const refusal = json({ error: caughtError4.message }, 403);
        refusal.headers.append(
          "set-cookie",
          "__Host-paws-login=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
        );
        return refusal;
      }
      journalCaught(caughtError4, "access.callback.completeWorkspaceOAuth", null);
      return json({ error: "Linear sign-in could not be completed. Start sign-in again." }, 400);
    }
  }
  /* Invariant: Sign-in without Linear: the setup link, then GitHub for everyone an admin invited. */
  async function githubRoutes(
    request: Request,
    url: URL,
    path: string,
    ip: string,
  ): Promise<Response | null> {
    const client = options.githubAttributionClient;
    if (path === "/setup" || path === "/auth/github") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      const perIp = limits.startsPerIp.take(ip);
      if (!perIp.allowed) return limited(limits.startsPerIp, perIp.retryAfterSeconds);
      if (client === undefined) return json({ error: GITHUB_NOT_CONFIGURED }, 503);
      let bootstrap: string | null = null;
      if (path === "/setup") {
        if ((await store.run(standaloneWorkspaceSteps)) !== null)
          return page("Paws is already set up. Sign in with GitHub to open your workspace.", 410);
        const expected = (await options.setup?.token()) ?? null;
        if (expected === null || !sameSecret(url.searchParams.get("token"), expected))
          return page(
            'This setup link is not valid. Run "paws setup-link" on the server for the current link.',
            403,
          );
        bootstrap = await issueWorkspaceBootstrap(options.store, null, now());
      }
      return beginGitHubSignIn(options.store, { client, origin, now: now(), bootstrap });
    }
    if (path !== GITHUB_SIGN_IN_CALLBACK) return null;
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const failures = limits.failedCallbacksPerIp.check(ip);
    if (!failures.allowed) return limited(limits.failedCallbacksPerIp, failures.retryAfterSeconds);
    const response =
      client === undefined
        ? json({ error: GITHUB_NOT_CONFIGURED }, 503)
        : await githubCallback(request, client);
    if (response.status !== 303) limits.failedCallbacksPerIp.record(ip);
    return response;
  }
  async function githubCallback(
    request: Request,
    client: { clientId: string; clientSecret: string },
  ): Promise<Response> {
    const refuse = (message: string) => {
      const refusal = page(message, 403);
      refusal.headers.append("set-cookie", CLEAR_LOGIN_COOKIE);
      return refusal;
    };
    try {
      const result = await completeGitHubSignIn(options.store, request, {
        client,
        origin,
        now: now(),
        fetch: options.fetch ?? fetch,
      });
      let workspace: { id: string } | null;
      let userId: string;
      if (result.bootstrapHash !== null) {
        const claimed = await claimStandaloneWorkspace(options.store, {
          tokenHash: result.bootstrapHash,
          workspaceId: workspaceId(now()),
          name: options.setup?.name ?? "Paws",
          github: result.user,
          newUserId: workspaceId(now()),
          now: now(),
        });
        await options.setup?.forget();
        workspace = claimed.workspace;
        userId = claimed.userId;
      } else {
        workspace = await store.run(standaloneWorkspaceSteps);
        if (workspace === null)
          return refuse(
            'Paws is not set up yet. Open the setup link from "paws setup-link" on the server first.',
          );
        const signedIn = await signInWithGitHub(options.store, {
          workspaceId: workspace.id,
          github: result.user,
          newUserId: workspaceId(now()),
          now: now(),
        });
        if (signedIn.outcome === "revoked") throw new WorkspaceAccessRevoked();
        if (signedIn.outcome === "not-invited")
          return refuse(
            `${result.user.login} has not been invited to this Paws workspace. Ask a workspace admin to invite your GitHub account.`,
          );
        userId = signedIn.userId;
      }
      const previous = await requestWorkspaceSession(store, request, now());
      if (previous !== null) await deleteSession(previous.session.tokenHash);
      const issued = await issueWorkspaceSession(options.store, {
        userId,
        workspaceId: workspace.id,
        now: now(),
      });
      const headers = new Headers({
        location: dashboardPath(),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      headers.append("set-cookie", workspaceSessionCookie(issued.token));
      headers.append("set-cookie", CLEAR_LOGIN_COOKIE);
      return new Response(null, { status: 303, headers });
    } catch (error) {
      if (error instanceof WorkspaceAccessRevoked) {
        const refusal = json({ error: error.message }, 403);
        refusal.headers.append("set-cookie", CLEAR_LOGIN_COOKIE);
        return refusal;
      }
      journalCaught(error, "access.githubCallback", null);
      return json({ error: "GitHub sign-in could not be completed. Start sign-in again." }, 400);
    }
  }
  async function sessionRoutes(request: Request, url: URL, path: string): Promise<Response> {
    let access;
    try {
      access =
        path === "/api/auth/logout"
          ? await requestWorkspaceSession(store, request, now())
          : await authenticate(request);
    } catch (caughtError5) {
      journalCaught(caughtError5, "access.sessionRoutes.requestWorkspaceSession", null);
      return json({ error: "Linear membership could not be refreshed." }, 503);
    }
    if (access === null)
      return json(
        signIn === "github"
          ? {
              error: "Sign in to Paws.",
              signIn,
              configured: options.githubAttributionClient !== undefined,
            }
          : { error: "Sign in to Paws." },
        401,
      );
    const selected = url.searchParams.get("workspaceId") ?? request.headers.get("x-paws-workspace");
    if (selected !== null && selected !== access.principal.workspaceId)
      return json({ error: "Workspace access denied." }, 403);
    if (path === "/api/workspaces/select") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      if (request.headers.get("origin") !== origin || !validWorkspaceCsrf(request, access.session))
        return json({ error: "CSRF token required." }, 403);
      const body = await readWorkspaceJson(request).catch((caughtError6) => {
        journalCaught(caughtError6, "access.sessionRoutes.readWorkspaceJson", null);
        return null;
      });
      if (
        typeof body !== "object" ||
        body === null ||
        Array.isArray(body) ||
        Object.keys(body).length !== 1 ||
        !("workspaceId" in body) ||
        body.workspaceId !== access.principal.workspaceId
      )
        return json({ error: "This workspace is not installed or authorized." }, 403);
      return json({ ok: true });
    }
    const decisionResponse = await handleDecisions(request, {
      store: options.store,
      ...access,
      origin,
      clientId: await clientId(),
      now,
    });
    if (decisionResponse !== null) return decisionResponse;
    const administration = await handleWorkspaceAdministration(request, {
      store: options.store,
      ...access,
      origin,
      now: now(),
      interruptItem: options.interruptItem,
      onMemberRevoked: options.onMemberRevoked,
      verifyTeam: options.verifyTeam,
      ...(memberships === undefined ? {} : { memberships }),
    });
    if (administration !== null) return administration;
    const invites = await handleWorkspaceInvites(request, {
      store: options.store,
      ...access,
      origin,
      now: now(),
    });
    if (invites !== null) return invites;
    if (path === "/api/auth/session" && request.method === "GET") {
      const member = await memberOf(access.principal.workspaceId, access.principal.userId);
      const repositories = await store.run((q) =>
        countWorkspaceRepositoriesSteps(q, access.principal.workspaceId),
      );
      return json({
        ...access.principal,
        ...(options.pluginsEnabled?.() ? { pluginSystem: true } : {}),
        user: member ? { name: member.name, email: member.email } : null,
        csrfToken: access.session.csrfToken,
        workspaces: await userWorkspaces(access.principal.userId),
        setup: { repositories, complete: local || repositories > 0 },
        mode: (local ? "local" : "connected") satisfies WorkspaceMode,
        signIn,
      });
    }
    if (path === "/api/workspaces" && request.method === "GET")
      return json({ workspaces: await userWorkspaces(access.principal.userId) });
    if (path === "/api/auth/logout" && request.method === "POST") {
      if (request.headers.get("origin") !== origin || !validWorkspaceCsrf(request, access.session))
        return json({ error: "CSRF token required." }, 403);
      await deleteSession(access.session.tokenHash);
      const ended = {
        workspaceId: access.principal.workspaceId,
        userId: access.principal.userId,
        action: "session.ended",
        subject: access.principal.userId,
        now: now(),
      };
      await store.run((q) => auditWorkspaceAccessSteps(q, ended));
      return Response.json(
        { ok: true },
        {
          headers: {
            "cache-control": "no-store",
            "set-cookie": local
              ? clearLocalWorkspaceSessionCookie()
              : clearWorkspaceSessionCookie(),
          },
        },
      );
    }
    return json({ error: "Method not allowed" }, 405);
  }
  const operations = new Set<Promise<unknown>>();
  let closed = false;
  function track<T>(run: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new Error("Workspace access is stopping."));
    const operation = run();
    operations.add(operation);
    return operation.finally(() => operations.delete(operation));
  }
  return {
    authorizeLinearEvent: (event: Parameters<typeof linearActions.authorize>[0]) =>
      track(() => linearActions.authorize(event)),
    recheckLinearEvent: linearActions.recheck,
    authorizeLinearCommentActor: (actor: Parameters<typeof linearActions.authorizeActor>[0]) =>
      track(() => linearActions.authorizeActor(actor)),
    recheckLinearCommentActorSteps: linearActions.recheckActorSteps,
    authenticate: (request: Request) => track(() => authenticate(request)),
    repositoryTeams: (request: Request, signal: AbortSignal) =>
      track(async () => {
        const access = await authenticate(request);
        if (access?.principal.role !== "admin")
          throw new Error("Workspace team access is unavailable.");
        if (installed === null) {
          // Invariant: Without Linear the workspace has one team, and every connected repository is in it.
          const standaloneId = access.principal.workspaceId;
          const workspace = await options.store.run((q) => getWorkspaceSteps(q, standaloneId));
          if (workspace === null) throw new Error("Workspace no longer exists.");
          return [{ id: standaloneTeamId(standaloneId), name: workspace.name, key: "" }];
        }
        if (!options.readTeams) throw new Error("Workspace team access is unavailable.");
        return options.readTeams(signal);
      }),
    handle: (request: Request, client?: WorkspaceClient) => track(() => handle(request, client)),
    origin,
    /* Invariant: Null when Paws runs without Linear. */
    organizationId: installed?.id ?? null,
    mode: (local ? "local" : "connected") satisfies WorkspaceMode as WorkspaceMode,
    signIn,
    clientId,
    refreshMemberships: () => track(refreshMemberships),
    githubUserToken: (workspaceKey: string, userId: string) =>
      track(() => attribution.githubUserToken(workspaceKey, userId)),
    async stop() {
      closed = true;
      await Promise.allSettled([...operations]);
    },
  };
}

export type WorkspaceAccess = ReturnType<typeof createWorkspaceAccess>;

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function notFound(): Response {
  return page("This sign-in link is not active.", 404);
}

function page(message: string, status: number): Response {
  const text = message
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Paws</title><main><p>${text}</p></main>\n`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    },
  );
}

async function smallBody(request: Request): Promise<string> {
  const reader = request.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) return Buffer.concat(chunks).toString("utf8");
      length += result.value.byteLength;
      if (length > 4096) {
        await reader.cancel();
        throw new Error("Request too large");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
}
