import {
  memberCreditSteps,
  onboardingSteps,
  saveOnboardingSteps,
  workspaceMemberUsable,
  auditWorkspaceAccessSteps,
  claimStandaloneWorkspaceSteps,
  anyWorkspace,
  readSecretSteps,
  signInWithGitHub,
  standaloneWorkspaceSteps,
  countWorkspaceRepositoriesSteps,
  workspacePayerSteps,
  connectedProjectTrackerSteps,
  deleteWorkspaceSessionSteps,
  getWorkspaceSteps,
  standaloneTeamId,
  listUserWorkspacesSteps,
  takeAdminLinkSteps,
  workspaceMemberSteps,
  type Db,
} from "../db";
import { refreshStoredSecrets } from "../credentials";
import { GITHUB_APP_RECORD, type GitHubAppFields } from "../config";
import {
  invitationRefused,
  githubSetupPage,
  githubSetupFields,
  githubSetupForm,
} from "../onboarding";
import type { GitHubAppClient } from "./github-identity";
import { journalCaught } from "../journal";
import { ADMIN_LINK_PATH } from "./admin-link";
import { handleDecisions } from "./decisions";
import {
  createGitHubAttributionLink,
  type AccountMember,
  type GitHubAccount,
} from "./github-attribution";
import {
  type FirstSetup,
  saveGitHubAppSteps,
  finishGitHubAppRotation,
  beginGitHubSignIn,
  completeGitHubSignIn,
  GITHUB_SIGN_IN_CALLBACK,
} from "./github-sign-in";
import { handleWorkspaceInvites } from "./invites";
import { createRateLimiter, ONBOARDING_RATE_LIMITS, type RateLimiter } from "./rate-limit";
import { readBody, send, type RouteContract } from "../http-contract";
import { HTTP_CONTRACTS, workspaceContracts as routes } from "./http-contracts";
import { handleWorkspaceAdministration } from "./administration";
import type { WorkspaceMode } from "./mode";
import {
  clearLocalWorkspaceSessionCookie,
  clearWorkspaceSessionCookie,
  issueWorkspaceSession,
  WorkspaceAccessRevoked,
  issueWorkspaceBootstrap,
  requestWorkspaceSession,
  sameSecret,
  validWorkspaceCsrf,
  workspaceId,
  workspaceSessionCookie,
  workspaceTokenHash,
} from "./session";
import { dashboardPath } from "../dashboard-links";
import type { CodeHostGuide } from "../plugins";

const GITHUB_SIGN_IN_PATHS = ["/setup", "/auth/github", GITHUB_SIGN_IN_CALLBACK];
const GITHUB_NOT_CONFIGURED = "Open the private setup link to configure the GitHub App.";
const CLEAR_LOGIN_COOKIE = "__Host-paws-login=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0";

export type WorkspaceAccessOptions = {
  store: Db;
  /* Invariant: Without a code host nobody can connect repositories, so admins get in to install its plugin. */
  codeHostMissing?: boolean;
  codeHost?: CodeHostGuide;
  publicUrl: string;
  clientId: string | (() => Promise<string>);
  /* Invariant: Set for a local Paws: one owner and no sign-in. Only `startLocalWorkspaceAccess` sets it. */
  local?: boolean;
  setup?: {
    token: () => Promise<string | null>;
    forget: () => Promise<void>;
    name?: string;
    verify?: (fields: GitHubAppFields, signal: AbortSignal) => Promise<boolean>;
    configure?: (fields: GitHubAppFields) => { name: string; ciphertext: string };
  };
  fetch?: typeof fetch;
  now?: () => number;
  githubAttributionClient?: GitHubAppClient | (() => GitHubAppClient | undefined);
  /* Invariant: The member's own saved choice. Without it Paws keeps no authorization of a member. */
  pullRequestsAsMember?: (workspaceId: string, userId: string) => Promise<boolean>;
  secretsDir?: string;
  interruptItem?: (itemId: string) => Promise<void>;
  onMemberRevoked?: () => Promise<void>;
  // Security: Where over-limit counters are reported. Never receives a URL, code, state or cookie.
  log?: (line: string) => void;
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
  const local = options.local === true;
  const signIn = local ? null : ("github" as const);
  const now = options.now ?? Date.now;
  const { store } = options;
  const clientId = async () =>
    typeof options.clientId === "string" ? options.clientId : options.clientId();
  const memberOf = (workspaceKey: string, userId: string) =>
    store.run((q) => workspaceMemberSteps(q, workspaceKey, userId));
  const userWorkspaces = (userId: string) => store.run((q) => listUserWorkspacesSteps(q, userId));
  const deleteSession = (tokenHash: string) =>
    store.run((q) => deleteWorkspaceSessionSteps(q, tokenHash));
  const log = options.log ?? ((line: string) => console.warn(line));
  const limits = {
    startsPerIp: createRateLimiter(ONBOARDING_RATE_LIMITS.startsPerIp, now),
    failedCallbacksPerIp: createRateLimiter(ONBOARDING_RATE_LIMITS.failedCallbacksPerIp, now),
  };
  function limited(limiter: RateLimiter, retryAfterSeconds: number): Response {
    log(`Paws rate limit reached: ${limiter.rule.name}`);
    const response = json({ error: "Too many sign-in attempts. Try again later." }, 429);
    response.headers.set("retry-after", String(retryAfterSeconds));
    return response;
  }
  const githubClient = () => {
    const client =
      typeof options.githubAttributionClient === "function"
        ? options.githubAttributionClient()
        : options.githubAttributionClient;
    if (client && (!client.clientId || !client.clientSecret))
      throw new Error("Configured GitHub App client metadata is required.");
    return client;
  };
  if (typeof options.githubAttributionClient !== "function") githubClient();
  const attribution = createGitHubAttributionLink({
    store: options.store,
    origin,
    client: githubClient,
    local,
    secretsDir: options.secretsDir,
    pullRequestsAsMember: options.pullRequestsAsMember ?? (async () => false),
    refresh: async (workspaceKey, userId) => {
      if (!workspaceMemberUsable(await memberOf(workspaceKey, userId)))
        throw new Error("Current permitted workspace membership is required for attribution.");
    },
    fetch: options.fetch,
    now,
  });
  async function authenticate(request: Request) {
    if (new URL(request.url).origin !== origin) return null;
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
        ...(signIn === "github" ? GITHUB_SIGN_IN_PATHS : []),
        ...(local ? [] : [ADMIN_LINK_PATH]),
        "/api/auth/session",
        "/api/setup/onboarding",
        "/api/workspaces/audit",
        "/api/workspaces/decisions",
        "/api/auth/logout",
        "/api/workspaces",
        "/api/workspaces/members",
        "/api/workspaces/repositories",
        "/api/workspaces/select",
        "/api/workspaces/invites",
      ].includes(path)
    )
      return null;
    const contract = HTTP_CONTRACTS.find(
      (route) => route.path === path && route.method === request.method,
    );
    if (
      url.origin !== origin ||
      (request.headers.has("host") &&
        request.headers.get("host")?.toLowerCase() !== url.host.toLowerCase())
    )
      return json({ error: "Use the configured Paws origin." }, 403, contract);
    if (path === ADMIN_LINK_PATH) {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      const perIp = limits.startsPerIp.take(ip);
      if (!perIp.allowed) return limited(limits.startsPerIp, perIp.retryAfterSeconds);
      const admin = await adminLink(url);
      return admin === null
        ? page('This link is not valid. Run "paws admin-link" on the server for a new one.', 403)
        : openDashboard(request, admin);
    }
    if (signIn === "github") {
      const github = await githubRoutes(request, url, path, ip);
      if (github !== null) return github;
    }
    return sessionRoutes(request, url, path, contract);
  }
  async function openDashboard(
    request: Request,
    member: { userId: string; workspaceId: string },
    mcp: string | null = null,
  ): Promise<Response> {
    const previous = await requestWorkspaceSession(store, request, now());
    if (previous !== null) await deleteSession(previous.session.tokenHash);
    const issued = await issueWorkspaceSession(store, { ...member, now: now() });
    const headers = new Headers({
      location: mcp ? `/oauth/authorize?${mcp}` : dashboardPath(),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    headers.append("set-cookie", workspaceSessionCookie(issued.token));
    headers.append("set-cookie", CLEAR_LOGIN_COOKIE);
    return new Response(null, { status: 303, headers });
  }
  async function adminLink(url: URL): Promise<{ userId: string; workspaceId: string } | null> {
    const token = url.searchParams.get("token") ?? "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const link = await store.run((q) => takeAdminLinkSteps(q, workspaceTokenHash(token), now()));
    if (link === null) return null;
    const { workspaceId: workspaceKey, userId } = link;
    const workspace = await store.run((q) => getWorkspaceSteps(q, workspaceKey));
    if (workspace?.organizationId !== null) return null;
    const member = await memberOf(workspaceKey, userId);
    return workspaceMemberUsable(member) && member.role === "admin"
      ? { userId, workspaceId: workspaceKey }
      : null;
  }
  async function githubRoutes(
    request: Request,
    url: URL,
    path: string,
    ip: string,
  ): Promise<Response | null> {
    if (!GITHUB_SIGN_IN_PATHS.includes(path)) return null;
    let client = githubClient();
    if (path === "/setup" || path === "/auth/github") {
      const posting = path === "/setup" && request.method === "POST";
      if (request.method !== "GET" && !posting) return json({ error: "Method not allowed" }, 405);
      const perIp = limits.startsPerIp.take(ip);
      if (!perIp.allowed) return limited(limits.startsPerIp, perIp.retryAfterSeconds);
      if (posting && request.headers.get("origin") !== origin)
        return page("Use the private setup link.", 403);
      let setup: (FirstSetup & { secretsDir: string }) | undefined;
      let bootstrap: string | null = null;
      if (path === "/setup") {
        if (options.setup && (await anyWorkspace(store)))
          return page("Paws is already set up. Sign in with GitHub to open your workspace.", 410);
        const expected = (await options.setup?.token()) ?? null;
        const form = posting && expected ? await githubSetupForm(request) : url.searchParams;
        if (form instanceof Response) return form;
        if (
          !expected ||
          form.getAll("token").length !== 1 ||
          !sameSecret(form.get("token"), expected)
        )
          return page(
            'This setup link is not valid. Run "paws setup-link" on the server for the current link.',
            403,
          );
        if (client === undefined) {
          if (!options.setup?.configure || !options.secretsDir)
            return json({ error: GITHUB_NOT_CONFIGURED }, 503);
          if (!posting) return githubSetupPage(origin, expected, options.codeHost);
          let fields: GitHubAppFields;
          try {
            fields = githubSetupFields(form);
          } catch {
            return githubSetupPage(
              origin,
              expected,
              options.codeHost,
              "Enter the numeric App ID, client ID, client secret, webhook secret and an RSA private key in PEM format.",
            );
          }
          const stored = await store.run((q) => readSecretSteps(q, GITHUB_APP_RECORD));
          if (options.setup.verify) {
            const verified = await options.setup
              .verify(fields, AbortSignal.any([request.signal, AbortSignal.timeout(30000)]))
              .catch(() => false);
            if (!verified)
              return githubSetupPage(
                origin,
                expected,
                options.codeHost,
                "GitHub could not verify this App. Check the App ID, client ID and private key, then try again.",
              );
          }
          setup = {
            fields,
            version: stored?.version ?? null,
            tokenHash: workspaceTokenHash(expected),
            secretsDir: options.secretsDir,
          };
          client = fields;
        } else if (posting) return page("The GitHub App is already configured.", 409);
        bootstrap = await issueWorkspaceBootstrap(options.store, null, now());
      }
      if (client === undefined) return json({ error: GITHUB_NOT_CONFIGURED }, 503);
      return beginGitHubSignIn(options.store, {
        client,
        setup,
        origin,
        now: now(),
        bootstrap,
        mcp: path === "/auth/github" ? url.searchParams.get("mcp") : null,
      });
    }
    if (path !== GITHUB_SIGN_IN_CALLBACK) return null;
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const failures = limits.failedCallbacksPerIp.check(ip);
    if (!failures.allowed) return limited(limits.failedCallbacksPerIp, failures.retryAfterSeconds);
    const response =
      client === undefined && !options.setup?.configure
        ? json({ error: GITHUB_NOT_CONFIGURED }, 503)
        : await githubCallback(request, client);
    if (response.status !== 303) limits.failedCallbacksPerIp.record(ip);
    return response;
  }
  async function githubCallback(
    request: Request,
    client: GitHubAppClient | undefined,
  ): Promise<Response> {
    const refuse = (message: string) => {
      const refusal = page(message, 403, true);
      refusal.headers.append("set-cookie", CLEAR_LOGIN_COOKIE);
      return refusal;
    };
    try {
      const result = await completeGitHubSignIn(options.store, request, {
        secretsDir: options.secretsDir,
        client,
        origin,
        now: now(),
        fetch: options.fetch ?? fetch,
      });
      if (result.setup && "sessionHash" in result.setup) {
        if (!options.secretsDir) return refuse("GitHub App changes are unavailable.");
        await finishGitHubAppRotation(store, request, result.setup, {
          githubId: result.user.id,
          now: now(),
          secretsDir: options.secretsDir,
        });
        return new Response(null, {
          status: 303,
          headers: {
            location: dashboardPath(
              `/workspace/plugins/${options.codeHost?.id.replace(":", "/") ?? ""}`,
            ),
            "set-cookie": CLEAR_LOGIN_COOKIE,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          },
        });
      }
      let workspace: { id: string } | null;
      let userId: string;
      if (result.bootstrapHash !== null) {
        const setup = result.setup;
        const { secretsDir } = options;
        const configure = options.setup?.configure;
        if (setup) {
          const token = await options.setup?.token();
          if (
            !token ||
            !secretsDir ||
            !configure ||
            githubClient() ||
            !sameSecret(workspaceTokenHash(token), setup.tokenHash)
          )
            return refuse("The GitHub App setup is no longer valid.");
        }
        const input = {
          tokenHash: result.bootstrapHash,
          workspaceId: workspaceId(now()),
          name: options.setup?.name ?? "Paws",
          github: result.user,
          newUserId: workspaceId(now()),
          now: now(),
        };
        // Security: A losing claim or failed credential write must leave both the admin and App unchanged.
        const claimed = await store.transaction(function* (q) {
          const owner = yield* claimStandaloneWorkspaceSteps(q, input);
          if (setup) yield* saveGitHubAppSteps(q, setup, secretsDir!, input.now, configure);
          return owner;
        });
        if (setup) await refreshStoredSecrets();
        await options.setup
          ?.forget()
          .catch((error) => journalCaught(error, "access.forgetSetup", null));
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
        if (signedIn.outcome === "not-invited") {
          const refused = invitationRefused(result.user.login);
          refused.headers.append("set-cookie", CLEAR_LOGIN_COOKIE);
          return refused;
        }
        userId = signedIn.userId;
      }
      return await openDashboard(request, { userId, workspaceId: workspace.id }, result.mcp);
    } catch (error) {
      if (error instanceof WorkspaceAccessRevoked) {
        const refusal = json({ error: error.message }, 403);
        refusal.headers.append("set-cookie", CLEAR_LOGIN_COOKIE);
        return refusal;
      }
      journalCaught(new Error("GitHub sign-in failed."), "access.githubCallback", null);
      const response = json(
        {
          error:
            "GitHub sign-in could not be completed. Start sign-in again or reopen the private setup link.",
        },
        400,
      );
      response.headers.append("set-cookie", CLEAR_LOGIN_COOKIE);
      return response;
    }
  }
  async function sessionRoutes(
    request: Request,
    url: URL,
    path: string,
    contract?: RouteContract,
  ): Promise<Response> {
    let access;
    try {
      access =
        path === "/api/auth/logout"
          ? await requestWorkspaceSession(store, request, now())
          : await authenticate(request);
    } catch (caughtError5) {
      journalCaught(caughtError5, "access.sessionRoutes.requestWorkspaceSession", null);
      return json({ error: "Workspace access could not be checked." }, 503, contract);
    }
    if (access === null)
      return json(
        signIn === "github"
          ? {
              error: "Sign in to Paws.",
              signIn,
              configured: githubClient() !== undefined,
            }
          : { error: "Sign in to Paws." },
        401,
        contract,
      );
    const selected = url.searchParams.get("workspaceId") ?? request.headers.get("x-paws-workspace");
    if (selected !== null && selected !== access.principal.workspaceId)
      return json({ error: "Workspace access denied." }, 403, contract);
    if (path === "/api/workspaces/select") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      if (request.headers.get("origin") !== origin || !validWorkspaceCsrf(request, access.session))
        return json({ error: "CSRF token required." }, 403, contract);
      const body = await readBody(routes.select, request, 16 * 1024).catch((caughtError6) => {
        journalCaught(caughtError6, "access.sessionRoutes.readWorkspaceJson", null);
        return null;
      });
      if (body?.workspaceId !== access.principal.workspaceId)
        return json({ error: "This workspace is not installed or authorized." }, 403, contract);
      return json({ ok: true }, 200, routes.select);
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
    });
    if (administration !== null) return administration;
    const invites = await handleWorkspaceInvites(request, {
      store: options.store,
      ...access,
      origin,
      now: now(),
    });
    if (invites !== null) return invites;
    if (path === "/api/setup/onboarding" && request.method === "PUT") {
      if (request.headers.get("origin") !== origin || !validWorkspaceCsrf(request, access.session))
        return json({ error: "CSRF token required." }, 403, contract);
      const change = await readBody(routes.onboarding, request, 2048).catch((error) => {
        journalCaught(error, "access.onboarding.read", null);
        return null;
      });
      if (
        !change ||
        (change.role === "member" &&
          (change.preset !== "local" ||
            !["workspace", "connections", "review"].includes(change.resumeAt))) ||
        (change.role === "admin" && change.resumeAt === "connections")
      )
        return json({ error: "Invalid onboarding step." }, 400, contract);
      const viewer = access.principal;
      if (viewer.workspaceId !== change.workspaceId || viewer.role !== change.role)
        return json({ error: "Workspace access changed." }, 403, contract);
      const saved = await store.transaction(function* (q) {
        const member = yield* workspaceMemberSteps(q, viewer.workspaceId, viewer.userId);
        if (!workspaceMemberUsable(member) || member.role !== viewer.role) return false;
        return yield* saveOnboardingSteps(q, viewer, change, now());
      });
      if (saved === false) return json({ error: "Workspace access changed." }, 403, contract);
      if (!saved)
        return json({ error: "Setup changed in another tab. Reload to continue." }, 409, contract);
      return json(saved, 200, contract);
    }
    if (path === "/api/auth/session" && request.method === "GET") {
      const member = await memberOf(access.principal.workspaceId, access.principal.userId);
      const { repositories, payer, projects } = await store.run(function* (q) {
        const workspaceKey = access.principal.workspaceId;
        return {
          repositories: yield* countWorkspaceRepositoriesSteps(q, workspaceKey),
          payer: yield* workspacePayerSteps(q, workspaceKey),
          projects:
            access.principal.role === "admin" &&
            !local &&
            (yield* connectedProjectTrackerSteps(q, workspaceKey)),
        };
      });
      return json({
        ...access.principal,
        ...(payer === "workspace" ? { workspacePays: true } : {}),
        ...(projects ? { projects: true } : {}),
        onboarding: await store.run((q) => onboardingSteps(q, access.principal)),
        ...(access.principal.role === "member"
          ? {
              commitCredit: await store.run((q) =>
                memberCreditSteps(q, access.principal.workspaceId, access.principal.userId),
              ),
            }
          : {}),
        ...(options.codeHostMissing ? { codeHostMissing: true } : {}),
        ...(options.codeHost ? { codeHost: options.codeHost } : {}),
        user: member ? { name: member.name, email: member.email } : null,
        csrfToken: access.session.csrfToken,
        workspaces: await userWorkspaces(access.principal.userId),
        setup: {
          repositories,
          complete:
            local ||
            repositories > 0 ||
            (options.codeHost?.app === undefined && access.principal.role === "admin"),
        },
        mode: (local ? "local" : "connected") satisfies WorkspaceMode,
        signIn,
      });
    }
    if (path === "/api/workspaces" && request.method === "GET")
      return json({ workspaces: await userWorkspaces(access.principal.userId) }, 200, routes.list);
    if (path === "/api/auth/logout" && request.method === "POST") {
      if (request.headers.get("origin") !== origin || !validWorkspaceCsrf(request, access.session))
        return json({ error: "CSRF token required." }, 403, routes.logout);
      await deleteSession(access.session.tokenHash);
      const ended = {
        workspaceId: access.principal.workspaceId,
        userId: access.principal.userId,
        action: "session.ended",
        subject: access.principal.userId,
        now: now(),
      };
      await store.run((q) => auditWorkspaceAccessSteps(q, ended));
      const response = send(routes.logout, 200, { ok: true });
      response.headers.set(
        "set-cookie",
        local ? clearLocalWorkspaceSessionCookie() : clearWorkspaceSessionCookie(),
      );
      return response;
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
    authenticate: (request: Request) => track(() => authenticate(request)),
    repositoryTeams: (request: Request) =>
      track(async () => {
        const access = await authenticate(request);
        if (access?.principal.role !== "admin")
          throw new Error("Workspace team access is unavailable.");
        const workspaceKey = access.principal.workspaceId;
        const workspace = await store.run((q) => getWorkspaceSteps(q, workspaceKey));
        if (workspace === null) throw new Error("Workspace no longer exists.");
        return [{ id: standaloneTeamId(workspaceKey), name: workspace.name, key: "" }];
      }),
    handle: (request: Request, client?: WorkspaceClient) => track(() => handle(request, client)),
    origin,
    mode: (local ? "local" : "connected") satisfies WorkspaceMode as WorkspaceMode,
    signIn,
    clientId,
    githubUserToken: (workspaceKey: string, userId: string) =>
      track(() => attribution.githubUserToken(workspaceKey, userId)),
    githubAccount: (request: Request, member: AccountMember): GitHubAccount => {
      const account = attribution.account(request, member);
      return {
        read: () => track(account.read),
        link: () => track(account.link),
        unlink: () => track(account.unlink),
        forgetGrant: () => track(account.forgetGrant),
      };
    },
    async stop() {
      closed = true;
      await Promise.allSettled([...operations]);
    },
  };
}

export type WorkspaceAccess = ReturnType<typeof createWorkspaceAccess>;

function json(body: unknown, status = 200, contract?: RouteContract): Response {
  if (contract) {
    const response = send(contract, status, body);
    response.headers.set("referrer-policy", "no-referrer");
    return response;
  }
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function page(message: string, status: number, retry = false): Response {
  const text = message
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Paws</title><main><p>${text}</p>${retry ? '<a href="/auth/github">Use the invited account</a>' : ""}</main>\n`,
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
