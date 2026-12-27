import { localOwnerSteps, type Db } from "../db";
import { createWorkspaceAccess, type WorkspaceAccess, type WorkspaceClient } from "./access";
import {
  issueWorkspaceSession,
  LOCAL_WORKSPACE_COOKIE,
  localWorkspaceSessionCookie,
  type RequestedWorkspaceSession,
} from "./session";

const NOT_CONNECTABLE =
  "This Paws is local and has one owner. It can't connect Linear or GitHub, or invite people, until it can switch to sign-in.";
const SIGN_IN_SOURCES = ["linear", "github", "github-issues"];
const SOURCES_PATH = "/api/settings/issue-sources";
const CONNECT_PATHS = [
  "/api/workspaces/github-app",
  "/api/workspaces/github-connect",
  "/api/workspaces/github-setup",
  "/api/workspaces/github-integration",
  "/api/workspaces/github-attribution",
  "/api/workspaces/invites",
  "/api/settings/linear-client",
  ...SIGN_IN_SOURCES.map((source) => `${SOURCES_PATH}/${source}`),
];
const SIGN_IN_PATH = /^\/(setup|auth|onboard)(\/|$)/;
const SOURCE_CALLBACK = /^\/api\/settings\/issue-sources\/[a-z][a-z0-9-]*\/callback$/;
/* Invariant: The routes above refuse to connect the same ones, so a local Paws doesn't offer them. */
export const localRefusesPlugin = ({ kind, id }: Readonly<{ kind: string; id: string }>) =>
  kind === "code-host" || (kind === "issue-provider" && SIGN_IN_SOURCES.includes(id));
const under = (paths: readonly string[], path: string) =>
  paths.some((entry) => path === entry || path.startsWith(`${entry}/`));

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

function ownAddresses(facts: LocalRequestFacts, listening: URL, loopback: boolean): URL[] {
  if (!loopback) {
    const host = facts.host?.toLowerCase() ?? null;
    const named = host === null ? null : URL.parse(`http://${host}`);
    return named !== null && named.host === host ? [named] : [];
  }
  const byAddress = new URL(listening);
  if (WILDCARD_HOSTS.includes(byAddress.hostname)) byAddress.hostname = "127.0.0.1";
  const byName = new URL(byAddress);
  byName.hostname = "localhost";
  return [byAddress, byName];
}
/* Security: A name of another site can point at this computer, and pages of other sites and ports run in the owner's browser. So the address has to be the dashboard's own, and only its own pages read or write. */
export function checkLocalRequest(facts: LocalRequestFacts, listening: URL): LocalRequestCheck {
  const refuse = (reason: LocalRefusal) => ({ allowed: false, reason }) as const;
  if (facts.peer === null) return refuse("not_this_computer");
  const loopback = LOOPBACK_PEERS.includes(facts.peer);
  if (!loopback && !onTailnet(facts.peer)) return refuse("not_this_computer");
  if (facts.forwarded) return refuse("forwarded");
  const host = facts.host?.toLowerCase();
  const own = ownAddresses(facts, listening, loopback).find((address) => address.host === host);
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
  server: { peer: string | null; listening: URL | undefined },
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
        (name) => name === "forwarded" || name.startsWith("x-forwarded-"),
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
  );
  return check.allowed ? null : refusal(REFUSALS[check.reason], 403);
}

function isIssueSourceCallback(request: Request): boolean {
  return request.method === "GET" && SOURCE_CALLBACK.test(new URL(request.url).pathname);
}

/* Invariant: How a local Paws opens. The session route signs the one owner in, and every other request needs that session. */
export function startLocalWorkspaceAccess(options: {
  store: Db;
  linearMissing?: boolean;
  secretsDir?: string;
  interruptItem?: (itemId: string) => Promise<void>;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  // Why: The owner opens Paws under 127.0.0.1 or localhost, so the origin comes from each request. `refuseLocalRequest` runs first.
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
