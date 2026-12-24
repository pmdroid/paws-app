import { dashboardPath } from "../dashboard-links";
import { timingSafeEqual } from "node:crypto";
import { journalCaught } from "../journal";
import type { IssueSourceFailure, IssueSources } from "./sources";

/** Lists every source plugin with the workspace's connect state. */
export const ISSUE_SOURCES_PATH = "/api/settings/issue-sources";

const MAX_BODY_BYTES = 128 * 1024;

export type IssueSourceRoutesOptions = {
  sources: Pick<
    IssueSources,
    "list" | "saveSettings" | "connect" | "callback" | "disconnect" | "identity" | "identities"
  >;
  memberOnly?: boolean;
  workspaceId: string;
  /** The signed-in member, or null on a local Paws with no sign-in. */
  userId: string | null;
  csrfToken: string;
  /** The address the browser reaches Paws at. The source sends the browser back under it. */
  origin: string;
  /** Where the browser lands after a sign-in at the source. */
  integrationsPath: string;
  /** Records a connect, disconnect or settings change in the audit history. */
  audit?: (action: string, subject: string) => Promise<void>;
};

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

function sameToken(token: string | null, expected: string): boolean {
  if (token === null) return false;
  const actual = Buffer.from(token);
  const correct = Buffer.from(expected);
  return actual.length === correct.length && timingSafeEqual(actual, correct);
}

async function readJson(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    throw new Error("Expected JSON");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_BODY_BYTES) throw new Error("Body too large");
  return bytes.byteLength === 0 ? {} : JSON.parse(new TextDecoder().decode(bytes));
}

function refused(failure: IssueSourceFailure): Response {
  const status =
    failure.reason === "unknown_source" ? 404 : failure.reason === "failed" ? 502 : 409;
  return json(
    { error: failure.message, reason: failure.reason },
    failure.reason === "invalid_settings" ? 400 : status,
  );
}

/** The path the source sends the browser back to after a sign-in. */
export function issueSourceCallbackPath(source: string): string {
  return `${ISSUE_SOURCES_PATH}/${source}/callback`;
}

/**
 * The source plugin routes of the Integrations page:
 *
 * - `GET /api/settings/issue-sources` lists each source with its connect state and settings.
 * - `PUT /api/settings/issue-sources/<source>/settings` saves settings checked by `configSchema`.
 * - `POST /api/settings/issue-sources/<source>/connect` begins a connect.
 * - `GET /api/settings/issue-sources/<source>/callback` finishes one the browser came back from.
 * - `POST /api/settings/issue-sources/<source>/disconnect` disconnects.
 *
 * Members can only manage their own links. Workspace configuration requires an admin.
 */
export async function handleIssueSourceRequest(
  request: Request,
  options: IssueSourceRoutesOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== ISSUE_SOURCES_PATH && !path.startsWith(`${ISSUE_SOURCES_PATH}/`)) return null;
  const { sources, workspaceId } = options;
  const { userId } = options;
  if (userId && path === ISSUE_SOURCES_PATH + "/identities" && request.method === "GET")
    return json({ sources: await sources.identities(workspaceId, userId) });
  const [source, action, ...rest] = path.slice(ISSUE_SOURCES_PATH.length + 1).split("/");
  if (userId && source && !rest.length) {
    const callbackUrl = options.origin + issueSourceCallbackPath(source);
    if (
      action === "callback" &&
      request.method === "GET" &&
      url.searchParams.get("state")?.startsWith("link.")
    ) {
      const linked = await sources.identity(
        workspaceId,
        userId,
        source,
        callbackUrl,
        url.searchParams,
      );
      return new Response(null, {
        status: 303,
        headers: {
          Location: dashboardPath("/settings/account?tracker=" + (linked ? "linked" : "failed")),
          "Cache-Control": "no-store",
        },
      });
    }
    if (action === "link" || action === "unlink") {
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
        return json({ error: "CSRF token missing" }, 403);
      const result = await sources.identity(workspaceId, userId, source, callbackUrl, action);
      if (!result) return json({ error: "This tracker account could not be linked." }, 409);
      return json(typeof result === "string" ? { redirect: result } : {});
    }
  }
  if (options.memberOnly) return json({ error: "Only workspace admins can connect sources." }, 403);
  const listing = async () => json({ sources: await sources.list(workspaceId) });
  if (path === ISSUE_SOURCES_PATH) {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return listing();
  }
  if (!source || !action || rest.length > 0) return json({ error: "Not found" }, 404);
  const callbackUrl = `${options.origin}${issueSourceCallbackPath(source)}`;

  if (action === "callback") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const query: Record<string, string> = {};
    for (const [name, value] of url.searchParams) query[name] = value;
    const outcome = await sources.callback(source, {
      query,
      callbackUrl,
      userId: options.userId,
    });
    if (outcome.ok && outcome.workspaceId === workspaceId)
      await options.audit?.("issue_source.connect", `Connected ${source}`);
    const target = new URL(options.integrationsPath, options.origin);
    target.searchParams.set("source", source);
    target.searchParams.set("connect", outcome.ok ? "connected" : outcome.reason);
    return new Response(null, {
      status: 303,
      headers: { Location: `${target.pathname}${target.search}`, "Cache-Control": "no-store" },
    });
  }

  if (action !== "settings" && action !== "connect" && action !== "disconnect")
    return json({ error: "Not found" }, 404);
  if (request.method !== (action === "settings" ? "PUT" : "POST"))
    return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);

  if (action === "settings") {
    let body: unknown;
    try {
      body = await readJson(request);
    } catch (error) {
      journalCaught(error, "issueSources.routes.readJson", null);
      return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
    }
    const config =
      typeof body === "object" && body !== null ? (body as { config?: unknown }).config : undefined;
    const saved = await sources.saveSettings(workspaceId, source, config);
    if (!saved.ok) return refused(saved);
    await options.audit?.("issue_source.settings", `Saved ${source} settings`);
    return listing();
  }

  if (action === "connect") {
    const outcome = await sources.connect(workspaceId, source, {
      userId: options.userId,
      callbackUrl,
    });
    if (!outcome.ok) return refused(outcome);
    if (outcome.kind === "redirect") return json({ redirect: outcome.url });
    await options.audit?.("issue_source.connect", `Connected ${source}`);
    return json({ connected: true, sources: await sources.list(workspaceId) });
  }

  const outcome = await sources.disconnect(workspaceId, source);
  if (!outcome.ok) return refused(outcome);
  await options.audit?.("issue_source.disconnect", `Disconnected ${source}`);
  return listing();
}
