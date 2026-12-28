import { dashboardPath } from "../dashboard-links";
import type { IssueSources } from "./sources";

export const ISSUE_SOURCES_PATH = "/api/settings/issue-sources";

export type IssueSourceRoutesOptions = {
  sources: Pick<IssueSources, "list" | "callback" | "identity">;
  memberOnly?: boolean;
  workspaceId: string;
  userId: string | null;
  origin: string;
  audit?: (action: string, subject: string) => Promise<void>;
};

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

function openPage(path: string): Response {
  return new Response(null, {
    status: 303,
    headers: { Location: dashboardPath(path), "Cache-Control": "no-store" },
  });
}

export function issueSourceCallbackPath(source: string): string {
  return `${ISSUE_SOURCES_PATH}/${source}/callback`;
}

/* Invariant: `GET /api/settings/issue-sources` lists each tracker with its state for the Integrations page. `GET /api/settings/issue-sources/<source>/callback` finishes the sign-in a browser came back from: a workspace's connection for an admin, or a member's own account. The buttons that begin them are on the plugin pages. */
export async function handleIssueSourceRequest(
  request: Request,
  options: IssueSourceRoutesOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== ISSUE_SOURCES_PATH && !path.startsWith(`${ISSUE_SOURCES_PATH}/`)) return null;
  const { sources, workspaceId, userId } = options;
  const [source, action, ...rest] = path.slice(ISSUE_SOURCES_PATH.length + 1).split("/");
  const callback = source && action === "callback" && !rest.length ? source : null;
  if (path !== ISSUE_SOURCES_PATH && callback === null) return json({ error: "Not found" }, 404);
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const params = url.searchParams;
  if (callback && userId && params.get("state")?.startsWith("link.")) {
    const callbackUrl = options.origin + issueSourceCallbackPath(callback);
    await sources.identity(workspaceId, userId, callback, callbackUrl, params);
    return openPage("/settings/connections");
  }
  if (options.memberOnly) return json({ error: "Only workspace admins can connect sources." }, 403);
  if (callback === null) return json({ sources: await sources.list(workspaceId) });
  const outcome = await sources.callback(callback, {
    query: Object.fromEntries(params),
    callbackUrl: options.origin + issueSourceCallbackPath(callback),
    userId,
    workspaceId,
  });
  if (outcome.ok && outcome.workspaceId === workspaceId)
    await options.audit?.("issue_source.connect", `Connected ${callback}`);
  return openPage(`/workspace/plugins/issue-provider/${encodeURIComponent(callback)}`);
}
