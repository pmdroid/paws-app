import { localOwnerSteps, type Db } from "../db";
import { createWorkspaceAccess, type WorkspaceAccess, type WorkspaceClient } from "./access";
import type { OnboardingReadinessReader } from "./onboarding-page";
import {
  issueWorkspaceSession,
  LOCAL_WORKSPACE_COOKIE,
  localWorkspaceSessionCookie,
  type RequestedWorkspaceSession,
} from "./session";

const NOT_CONNECTABLE =
  "This Paws is local and has one owner. It can't connect Linear or GitHub, or invite people, until it can switch to sign-in.";
const SOURCES_PATH = "/api/settings/issue-sources";
const CONNECT_PATHS = [
  "/api/workspaces/github-app",
  "/api/workspaces/github-connect",
  "/api/workspaces/github-setup",
  "/api/workspaces/github-integration",
  "/api/workspaces/github-attribution",
  "/api/workspaces/invites",
  "/api/settings/linear-client",
  ...["linear", "github", "github-issues"].map((source) => `${SOURCES_PATH}/${source}`),
];
const SIGN_IN_PATH = /^\/(setup|auth|onboard)(\/|$)/;
const SOURCE_CALLBACK = /^\/api\/settings\/issue-sources\/[a-z][a-z0-9-]*\/callback$/;
const under = (paths: readonly string[], path: string) =>
  paths.some((entry) => path === entry || path.startsWith(`${entry}/`));

export function isIssueSourceCallback(request: Request): boolean {
  return request.method === "GET" && SOURCE_CALLBACK.test(new URL(request.url).pathname);
}

/* Invariant: How a local Paws opens. The session route signs the one owner in, and every other request needs that session. */
export function startLocalWorkspaceAccess(options: {
  store: Db;
  pluginsEnabled?: () => boolean;
  onboardingReadiness?: OnboardingReadinessReader;
  secretsDir?: string;
  interruptItem?: (itemId: string) => Promise<void>;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  // Why: The owner opens Paws under 127.0.0.1 or localhost and any port, so the origin comes from each request. The server checks first that the request is local.
  const at = (request: Request) =>
    createWorkspaceAccess({
      ...options,
      publicUrl: new URL(request.url).origin,
      clientId: "",
      installedOrganization: null,
      local: true,
    });
  async function signedIn(request: Request): Promise<{ request: Request; cookie: string | null }> {
    if ((await at(request).authenticate(request)) !== null) return { request, cookie: null };
    const owner = await options.store.run(localOwnerSteps);
    if (owner === null) throw new Error("This local Paws has no owner.");
    const { token } = await issueWorkspaceSession(options.store, { ...owner, now: now() });
    const headers = new Headers(request.headers);
    const others = (headers.get("cookie") ?? "")
      .split(";")
      .map((cookie) => cookie.trim())
      .filter((cookie) => cookie !== "" && !cookie.startsWith(`${LOCAL_WORKSPACE_COOKIE}=`));
    headers.set("cookie", [...others, `${LOCAL_WORKSPACE_COOKIE}=${token}`].join("; "));
    return {
      request: new Request(request.url, { headers }),
      cookie: localWorkspaceSessionCookie(token),
    };
  }
  // Why: A browser leaves out the strict local cookie when a source's own site sends it back, so the callback runs as the owner.
  async function authenticate(request: Request): Promise<RequestedWorkspaceSession | null> {
    const found = await at(request).authenticate(request);
    if (found !== null || !isIssueSourceCallback(request)) return found;
    const opened = await signedIn(request);
    return at(request).authenticate(opened.request);
  }
  async function handle(request: Request, client?: WorkspaceClient): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (SIGN_IN_PATH.test(path)) return refusal("A local Paws has no sign-in.", 404);
    if (under(CONNECT_PATHS, path)) return refusal(NOT_CONNECTABLE, 409);
    if (path !== "/api/auth/session" || request.method !== "GET")
      return at(request).handle(request, client);
    const opened = await signedIn(request);
    const response = await at(request).handle(opened.request, client);
    if (opened.cookie !== null) response?.headers.append("set-cookie", opened.cookie);
    return response;
  }
  const operations = new Set<Promise<unknown>>();
  let closed = false;
  function track<T>(run: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new Error("Workspace access is stopping."));
    const operation = run();
    operations.add(operation);
    return operation.finally(() => operations.delete(operation));
  }
  const access: WorkspaceAccess = {
    ...at(new Request("http://localhost/")),
    authenticate: (request) => track(() => authenticate(request)),
    repositoryTeams: (request, signal) => track(() => at(request).repositoryTeams(request, signal)),
    handle: (request, client) => track(() => handle(request, client)),
  };
  return {
    access: Promise.resolve(access),
    refresh: async () => {},
    async stop() {
      closed = true;
      await Promise.allSettled([...operations]);
    },
  };
}

function refusal(error: string, status: number): Response {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
}
