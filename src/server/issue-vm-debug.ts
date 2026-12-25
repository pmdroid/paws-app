import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { dashboardIssuePath } from "../dashboard-links";
import {
  nativeItemVisibilityKey,
  pluginIssueItemSteps,
  workItemForSessionSteps,
  type Db,
} from "../db";
import {
  linearIssueLink,
  isLinearTestIdentifier,
  type createHootIssueTracker,
  type HootIssueScope,
} from "../linear";
import { json, readJson, sameToken } from "../settings";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { itemIssueVmStatusSteps } from "../issue-vm";

export const ISSUE_VM_DEBUG_PATH = "/api/settings/issue-vm/debug";

type DebugScope = HootIssueScope & { workspaceId: string };
const SCOPE_KEYS = ["workspaceId", "organizationId", "teamId", "projectId"] as const;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function parseIssueVmDebugScope(raw: string | undefined): DebugScope | null {
  if (!raw) return null;
  let fields: unknown;
  try {
    fields = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(fields) || Object.keys(fields).length !== SCOPE_KEYS.length) return null;
  const { workspaceId, organizationId, teamId, projectId } = fields;
  if (
    typeof workspaceId !== "string" ||
    !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(workspaceId) ||
    typeof organizationId !== "string" ||
    !UUID.test(organizationId) ||
    typeof teamId !== "string" ||
    !UUID.test(teamId) ||
    typeof projectId !== "string" ||
    !UUID.test(projectId)
  )
    return null;
  return { workspaceId, organizationId, teamId, projectId };
}

type Tracker = Pick<ReturnType<typeof createHootIssueTracker>, "status">;
type MemberCheck = (
  scope: DebugScope,
  principal: WorkspacePrincipal,
  signal: AbortSignal,
) => Promise<unknown>;
type Access = { principal: WorkspacePrincipal; origin: string; csrfToken: string };

export function createIssueVmDebug(options: {
  scope: DebugScope;
  tracker: Tracker;
  store: Db;
  member: MemberCheck;
}) {
  return async (
    request: Request,
    access: Access,
    loadSessionIds: () => Promise<readonly string[]>,
  ): Promise<Response> => {
    if (access.principal.workspaceId !== options.scope.workspaceId)
      return json({ error: "Issue VM diagnostics are not configured." }, 404);
    if (!isWorkspaceAdmin(access.principal.role))
      return json({ error: "Workspace administration is required." }, 403);
    if (request.method === "GET") return json({ enabled: true });
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (
      request.headers.get("origin") !== access.origin ||
      !sameToken(request.headers.get("x-paws-csrf"), access.csrfToken)
    )
      return json({ error: "A valid CSRF token is required." }, 403);

    let input: unknown;
    try {
      input = await readJson(request);
    } catch {
      return json({ error: "Expected a JSON issue identifier." }, 400);
    }
    const identifier =
      isRecord(input) && Object.keys(input).length === 1 && typeof input.identifier === "string"
        ? input.identifier.trim().toUpperCase()
        : "";
    if (!isLinearTestIdentifier(identifier))
      return json({ error: "Enter a Linear issue identifier, for example TEST-123." }, 400);

    /* Why: Deliberately read-only. The operator delegates in Linear, as themselves, so the
     * ordinary Paws intake, placement and budget rules still apply.
     */
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
    try {
      if (!(await options.member(options.scope, access.principal, signal)))
        return json({ error: "Your Linear access to the test team could not be verified." }, 403);
      const issue = await options.tracker.status(options.scope, identifier, signal);
      const linearUrl = linearIssueLink(issue?.url ?? null, identifier);
      if (!issue || issue.identifier !== identifier || !linearUrl)
        return json({ error: "Issue not found in the configured Linear test project." }, 404);
      const sessionIds = await loadSessionIds();
      const run = await options.store.run(function* (q) {
        if (sessionIds.length === 0) return null;
        const { linearSession } = q.t;
        const session = yield* q.one(
          q.orm
            .select({ sessionId: linearSession.sessionId, startedAt: linearSession.createdAt })
            .from(linearSession)
            .where(
              and(
                eq(linearSession.issueId, issue.id),
                eq(linearSession.organizationId, options.scope.organizationId),
                eq(linearSession.teamId, options.scope.teamId),
                inArray(linearSession.sessionId, [...sessionIds]),
                isNull(linearSession.stoppedAt),
              ),
            )
            .orderBy(desc(linearSession.createdAt))
            .limit(1),
        );
        if (!session) {
          const item = yield* pluginIssueItemSteps(q, { ...options.scope, id: issue.id });
          if (!item || !sessionIds.includes(nativeItemVisibilityKey(item.id))) return null;
          const { phase } = yield* itemIssueVmStatusSteps(q, item.id, Date.now());
          return { phase, startedAt: item.createdAt };
        }
        const item = yield* workItemForSessionSteps(q, session.sessionId);
        if (!item) return { phase: null, startedAt: session.startedAt };
        const { phase } = yield* itemIssueVmStatusSteps(q, item.id, Date.now());
        return { phase, startedAt: session.startedAt };
      });
      return json({
        identifier,
        linearUrl,
        delegated: issue.delegated,
        pawsUrl: run ? dashboardIssuePath(identifier) : null,
        phase: run?.phase ?? null,
        sessionStartedAt: run?.startedAt ?? null,
      });
    } catch {
      return json({ error: "Issue VM diagnostics could not be read. Try again." }, 503);
    }
  };
}

export type IssueVmDebug = ReturnType<typeof createIssueVmDebug>;
