import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { dashboardIssuePath } from "../dashboard-links";
import {
  nativeItemVisibilityKey,
  issueSourceInstallSteps,
  memberSourceLinksSteps,
  pluginIssueItemSteps,
  workItemForSessionSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type Q,
} from "../db";
import type { IssueProjectScope, IssueSource, IssueProvider } from "../plugins";
import { json, readJson, sameToken } from "../settings";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { issueVmProviderLabel, itemIssueVmStatusSteps } from "../issue-vm";

export const ISSUE_VM_DEBUG_PATH = "/api/settings/issue-vm/debug";

type DebugScope = IssueProjectScope & { workspaceId: string };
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

type DebugInstall = {
  install: { workspaceId: string; instance: string };
  source: Pick<IssueSource, "member" | "testIssues">;
  provider: Pick<IssueProvider, "connection">;
};

function issueLink(raw: string | null, id: string) {
  const match = raw?.match(
    /^https:\/\/linear\.app\/([a-zA-Z0-9_-]+)\/issue\/([A-Z0-9_-]+)(?:[/?#]|$)/,
  );
  return match?.[2] === id ? `https://linear.app/${match[1]}/issue/${id}` : null;
}

function* labelledPhaseSteps(q: Q, itemId: string) {
  const { phase } = yield* itemIssueVmStatusSteps(q, itemId, Date.now());
  return phase && { ...phase, ...issueVmProviderLabel(phase.provider, q.vmProviders) };
}
function* linkedAdminSteps(q: Q, { workspaceId, userId }: WorkspacePrincipal, installId: string) {
  const member = yield* workspaceMemberSteps(q, workspaceId, userId);
  if (!workspaceMemberUsable(member) || !isWorkspaceAdmin(member.role)) return null;
  const links = yield* memberSourceLinksSteps(q, workspaceId, userId);
  const accounts = links.filter((link) => link.installId === installId);
  return accounts.length === 1 ? accounts[0]!.externalId : null;
}

type Access = { principal: WorkspacePrincipal; origin: string; csrfToken: string };

export function createIssueVmDebug(options: {
  scope: DebugScope;
  install: (workspaceId: string) => DebugInstall | null;
  store: Db;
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
    const { workspaceId, organizationId } = options.scope;
    const active = options.install(workspaceId);
    if (
      !active ||
      active.install.workspaceId !== workspaceId ||
      !active.source.member ||
      !active.source.testIssues
    )
      return json({ error: "Issue VM diagnostics are not configured." }, 404);
    const { install, provider } = active;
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
    if (!/^[A-Z][A-Z0-9]{0,15}-[1-9][0-9]{0,8}$/.test(identifier))
      return json({ error: "Enter a Linear issue identifier, for example TEST-123." }, 400);

    /* Why: Deliberately read-only. The operator delegates in Linear, as themselves, so the
     * ordinary Paws intake, placement and budget rules still apply.
     */
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
    try {
      const current = async () => {
        const row = await options.store.run((q) =>
          issueSourceInstallSteps(q, workspaceId, "linear"),
        );
        return row?.state === "connected" &&
          row.revokedAt === null &&
          row.account?.id === organizationId &&
          row.instance === install.instance &&
          options.install(workspaceId) === active
          ? row
          : null;
      };
      const unavailable = () => json({ error: "Issue VM diagnostics are not configured." }, 404);
      const initial = await current();
      if (!initial || !(await provider.connection()).connected) return unavailable();
      // Security: A reconnect during verification must not authorize a different Linear installation.
      const unchanged = async () => {
        const latest = await current();
        return latest?.id === initial.id && latest.connectedAt === initial.connectedAt;
      };
      const linkedAdmin = () =>
        options.store.run((q) => linkedAdminSteps(q, access.principal, initial.id));
      const denied = () =>
        json({ error: "Your Linear access to the test team could not be verified." }, 403);
      const externalId = await linkedAdmin();
      if (!externalId) return denied();
      const member = await active.source.member(workspaceId, externalId, signal, { fresh: true });
      if (
        member.userId !== externalId ||
        member.organizationId !== organizationId ||
        !member.active ||
        member.guest ||
        !member.teamIds.includes(options.scope.teamId) ||
        (await linkedAdmin()) !== externalId
      )
        return denied();
      if (!(await unchanged())) return unavailable();
      const issue = await active.source.testIssues(workspaceId, options.scope, identifier, signal);
      const linearUrl = issueLink(issue?.url ?? null, identifier);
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
          const phase = yield* labelledPhaseSteps(q, item.id);
          return { phase, startedAt: item.createdAt };
        }
        const item = yield* workItemForSessionSteps(q, session.sessionId);
        if (!item) return { phase: null, startedAt: session.startedAt };
        const phase = yield* labelledPhaseSteps(q, item.id);
        return { phase, startedAt: session.startedAt };
      });
      if (!(await unchanged())) return unavailable();
      if ((await linkedAdmin()) !== externalId) return denied();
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
