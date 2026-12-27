import { localOwnerSteps, type Db } from "../db";
import { createWorkspaceAccess, type WorkspaceAccess, type WorkspaceClient } from "./access";
import { GITHUB_ATTRIBUTION_PATH } from "./github-attribution";
import { GITHUB_APP_CALLBACK, GITHUB_ATTRIBUTION_CALLBACK } from "./github-callbacks";
import {
  cookieValue,
  issueWorkspaceSession,
  LOCAL_WORKSPACE_COOKIE,
  localWorkspaceSessionCookie,
  type RequestedWorkspaceSession,
} from "./session";

const NO_INVITES = "This Paws is local and has one owner. It can't invite people.";
const INVITES_PATH = "/api/workspaces/invites";
const CODE_HOST_CALLBACKS: readonly string[] = [GITHUB_APP_CALLBACK, GITHUB_ATTRIBUTION_CALLBACK];
const SIGN_IN_PATH = /^\/(setup|auth|onboard)(\/|$)/;
const SOURCE_CALLBACK = /^\/api\/settings\/issue-sources\/[a-z][a-z0-9-]*\/callback$/;
const under = (entry: string, path: string) => path === entry || path.startsWith(`${entry}/`);

export type LocalRequestFacts = Readonly<{
  peer: string | null;
  host: string | null;
  origin: string | null;
  fetchSite: string | null;
  fetchMode: string | null;
  fetchDest: string | null;
  forwarded: boolean;
  write: boolean;
  upgrade: boolean;
  target: "page" | "api" | "callback";
}>;

const REFUSALS = {
  not_this_computer: "This Paws opens only on the computer that it runs on and on its tailnet.",
  forwarded: "This Paws doesn't answer through a proxy.",
  wrong_host: "This Paws opens only at the address that it printed at its start.",
  missing_origin: "This Paws takes changes only from its own dashboard.",
  wrong_origin: "This Paws answers only its own dashboard.",
  other_site: "This Paws answers only its own dashboard, in a current browser.",
} as const;
type LocalRefusal = keyof typeof REFUSALS;

export type LocalRequestCheck =
  | Readonly<{ allowed: true }>
  | Readonly<{ allowed: false; reason: LocalRefusal }>;

const LOOPBACK_PEERS = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
const WILDCARD_HOSTS = ["0.0.0.0", "[::]"];

function onTailnet(peer: string): boolean {
  const v4 = peer.startsWith("::ffff:") ? peer.slice("::ffff:".length) : peer;
  const octets = v4.split(".");
  if (octets.length === 4) {
    const second = Number(octets[1]);
    return octets[0] === "100" && second >= 64 && second <= 127;
  }
  return peer.toLowerCase().startsWith("fd7a:115c:a1e0:");
}

function ownAddresses(listening: URL): URL[] {
  const byAddress = new URL(listening);
  if (WILDCARD_HOSTS.includes(byAddress.hostname)) byAddress.hostname = "127.0.0.1";
  const byName = new URL(byAddress);
  byName.hostname = "localhost";
  return [byAddress, byName];
}
/* Security: A name of another site can point at this computer, and pages of other sites and ports run in the owner's browser. So the address has to be the dashboard's own, and only its own pages read or write. */
export function checkLocalRequest(
  facts: LocalRequestFacts,
  listening: URL,
  published: URL | null = null,
): LocalRequestCheck {
  const refuse = (reason: LocalRefusal) => ({ allowed: false, reason }) as const;
  if (facts.peer === null) return refuse("not_this_computer");
  const loopback = LOOPBACK_PEERS.includes(facts.peer);
  const tailnet =
    !loopback &&
    onTailnet(facts.peer) &&
    listening.protocol === "https:" &&
    published?.protocol === "https:";
  if (!loopback && !tailnet) return refuse("not_this_computer");
  if (facts.forwarded) return refuse("forwarded");
  const host = facts.host?.toLowerCase();
  const own = (tailnet ? [published!] : ownAddresses(listening)).find(
    (address) => address.host === host,
  );
  if (own === undefined) return refuse("wrong_host");
  if (facts.origin === null && (facts.write || facts.upgrade)) return refuse("missing_origin");
  if (facts.origin !== null && facts.origin !== own.origin) return refuse("wrong_origin");
  if (facts.fetchSite === "same-origin" || facts.fetchSite === "none") return { allowed: true };
  if (facts.fetchSite === null)
    return facts.target === "page" ? { allowed: true } : refuse("other_site");
  // Why: A link on another site may open a page, and a source's own site sends the browser back to its callback. Neither answers data to that site.
  const opened =
    !facts.write &&
    !facts.upgrade &&
    facts.fetchMode === "navigate" &&
    facts.fetchDest === "document" &&
    facts.target !== "api";
  return opened ? { allowed: true } : refuse("other_site");
}

/* Invariant: Every request of a local Paws passes this before anything reads or makes a session. `peer` and `listening` come from the server and never from a header. */
export function refuseLocalRequest(
  request: Request,
  server: { peer: string | null; listening: URL | undefined; published?: URL | null },
): Response | null {
  const { headers, method } = request;
  const { pathname } = new URL(request.url);
  if (server.listening === undefined) return refusal(REFUSALS.not_this_computer, 403);
  const check = checkLocalRequest(
    {
      peer: server.peer,
      host: headers.get("host"),
      origin: headers.get("origin"),
      fetchSite: headers.get("sec-fetch-site"),
      fetchMode: headers.get("sec-fetch-mode"),
      fetchDest: headers.get("sec-fetch-dest"),
      forwarded: [...headers.keys()].some(
        (name) =>
          name === "forwarded" || name.startsWith("x-forwarded-") || name.startsWith("tailscale-"),
      ),
      write: !["GET", "HEAD", "OPTIONS"].includes(method),
      upgrade: headers.has("upgrade"),
      target: isIssueSourceCallback(request)
        ? "callback"
        : pathname.split("/")[1] === "api"
          ? "api"
          : "page",
    },
    server.listening,
    server.published ?? null,
  );
  return check.allowed ? null : refusal(REFUSALS[check.reason], 403);
}

function isIssueSourceCallback(request: Request): boolean {
  return request.method === "GET" && SOURCE_CALLBACK.test(new URL(request.url).pathname);
}

/* Why: GitHub sends the browser back to a page of Paws, and the strict local cookie stays behind on that way. This page opens the same address once more from Paws itself, so the callback finds the owner's session. */
function reopenedCallback(request: Request): Response | null {
  const { pathname, search } = new URL(request.url);
  if (
    request.method !== "GET" ||
    !CODE_HOST_CALLBACKS.includes(pathname) ||
    request.headers.get("sec-fetch-site") !== "cross-site" ||
    cookieValue(request, LOCAL_WORKSPACE_COOKIE) !== null
  )
    return null;
  const target = `${pathname}${search}`
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Paws</title><meta http-equiv="refresh" content="0;url=${target}"><main><p><a href="${target}">Go on to Paws</a></p></main>\n`,
    {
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

/* Invariant: How a local Paws opens. The session route signs the one owner in, and every other request needs that session. */
export function startLocalWorkspaceAccess(options: {
  store: Db;
  linearMissing?: boolean;
  codeHostMissing?: boolean;
  secretsDir?: string;
  /* Why: Read for each request, because the owner sets up the GitHub App while Paws runs. */
  githubAttributionClient?: () => { clientId: string; clientSecret: string } | undefined;
  interruptItem?: (itemId: string) => Promise<void>;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  // Why: The owner opens Paws under 127.0.0.1 or localhost, so the origin comes from each request. `refuseLocalRequest` runs first.
  const { githubAttributionClient, ...shared } = options;
  const at = (request: Request, client = false) =>
    createWorkspaceAccess({
      ...shared,
      ...(client ? { githubAttributionClient: githubAttributionClient?.() } : {}),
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
    if (SIGN_IN_PATH.test(path) && !CODE_HOST_CALLBACKS.includes(path))
      return refusal("A local Paws has no sign-in.", 404);
    if (under(INVITES_PATH, path)) return refusal(NO_INVITES, 409);
    const reopened = reopenedCallback(request);
    if (reopened !== null) return reopened;
    if (path === GITHUB_ATTRIBUTION_PATH || path === GITHUB_ATTRIBUTION_CALLBACK)
      return at(request, true).handle(request, client);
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
    githubUserToken: (workspaceId, userId) =>
      track(() => at(new Request("http://localhost/"), true).githubUserToken(workspaceId, userId)),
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
