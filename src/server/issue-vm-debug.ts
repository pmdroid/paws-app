import { ContractBodyError, ContractResponseError, readBody, send } from "../http-contract";
import { repositorySetupContracts as routes } from "./repositories";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { dashboardIssuePath } from "../dashboard-links";
import {
  nativeItemVisibilityKey,
  issueSourceInstallSteps,
  memberSourceLinksSteps,
  sourceIssueItemSteps,
  workItemForSessionSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type Q,
} from "../db";
import { isIssueKey } from "../core";
import {
  pluginAddress,
  type IssueProjectScope,
  type IssueSource,
  type IssueProvider,
} from "../plugins";
import { sameToken } from "../settings";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { issueVmProviderLabel, itemIssueVmStatusSteps } from "../issue-vm";

export const ISSUE_VM_DEBUG_PATH = "/api/settings/issue-vm/debug";

type DebugScope = IssueProjectScope & { workspaceId: string };
const SCOPE_KEYS = ["workspaceId", "organizationId", "teamId", "projectId"] as const;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const EXTERNAL_ID = /^[\w-]{1,100}$/;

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
    !EXTERNAL_ID.test(organizationId) ||
    typeof teamId !== "string" ||
    !EXTERNAL_ID.test(teamId) ||
    typeof projectId !== "string" ||
    !EXTERNAL_ID.test(projectId)
  )
    return null;
  return { workspaceId, organizationId, teamId, projectId };
}

type DebugSource = Pick<IssueSource, "definition" | "label" | "member" | "testIssues">;
type DebugInstall = {
  install: { workspaceId: string; instance: string };
  source: DebugSource;
  provider: Pick<IssueProvider, "connection">;
};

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
  installs: (workspaceId: string) => readonly DebugInstall[];
  store: Db;
}) {
  /* Why: The connected tracker whose account is the configured one, when it has test issues. */
  async function testTracker() {
    const { workspaceId, organizationId } = options.scope;
    for (const active of options.installs(workspaceId)) {
      const { install, provider } = active;
      const { definition, label, member, testIssues } = active.source;
      if (install.workspaceId !== workspaceId || !member || !testIssues) continue;
      const current = async () => {
        const row = await options.store.run((q) =>
          issueSourceInstallSteps(q, workspaceId, definition.name),
        );
        return row?.state === "connected" &&
          row.revokedAt === null &&
          row.account?.id === organizationId &&
          row.instance === install.instance &&
          options.installs(workspaceId).includes(active)
          ? row
          : null;
      };
      const row = await current();
      if (row && (await provider.connection()).connected)
        return {
          label,
          row,
          current,
          member: member.bind(active.source),
          testIssues: testIssues.bind(active.source),
          hosts: definition.hosts,
          instance: install.instance,
        };
    }
    return null;
  }

  return async (
    request: Request,
    access: Access,
    loadSessionIds: () => Promise<readonly string[]>,
  ): Promise<Response> => {
    const contract = request.method === "GET" ? routes.status : routes.inspect;
    if (access.principal.workspaceId !== options.scope.workspaceId)
      return send(contract, 404, { error: "Issue VM diagnostics are not configured." });
    if (!isWorkspaceAdmin(access.principal.role))
      return send(contract, 403, { error: "Workspace administration is required." });
    const { workspaceId, organizationId } = options.scope;
    const missing =
      "No connected tracker has test issues for the configured account. Connect one in Settings.";
    if (request.method === "GET") {
      const tracker = await testTracker();
      return send(
        contract,
        200,
        tracker ? { enabled: true, tracker: tracker.label } : { enabled: false, missing },
      );
    }
    if (request.method !== "POST") return send(contract, 405, { error: "Method not allowed." });
    if (
      request.headers.get("origin") !== access.origin ||
      !sameToken(request.headers.get("x-paws-csrf"), access.csrfToken)
    )
      return send(contract, 403, { error: "A valid CSRF token is required." });

    let identifier = "";
    try {
      const input = await readBody(routes.inspect, request, 128 * 1024);
      identifier = input.identifier.trim().toUpperCase();
    } catch (error) {
      if (!(error instanceof ContractBodyError && error.issues.length))
        return send(contract, 400, { error: "Expected a JSON issue identifier." });
    }
    if (!isIssueKey(identifier) || !/\d/.test(identifier))
      return send(contract, 400, { error: "Enter an issue identifier, for example TEST-123." });

    /* Why: Deliberately read-only. The operator hands the issue over in the tracker, as themselves, so the
     * ordinary Paws intake, placement and budget rules still apply.
     */
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
    try {
      const unavailable = () => send(contract, 404, { error: missing });
      const tracker = await testTracker();
      if (!tracker) return unavailable();
      const { label, row: initial, current, hosts } = tracker;
      // Security: A reconnect during verification must not authorize a different installation.
      const unchanged = async () => {
        const latest = await current();
        return latest?.id === initial.id && latest.connectedAt === initial.connectedAt;
      };
      const linkedAdmin = () =>
        options.store.run((q) => linkedAdminSteps(q, access.principal, initial.id));
      const denied = () =>
        send(contract, 403, {
          error: `Your ${label} access to the test team could not be verified.`,
        });
      const externalId = await linkedAdmin();
      if (!externalId) return denied();
      const member = await tracker.member(workspaceId, externalId, signal, { fresh: true });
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
      const issue = await tracker.testIssues(workspaceId, options.scope, identifier, signal);
      const url = pluginAddress(issue?.url, hosts);
      if (!issue || issue.identifier !== identifier || !url)
        return send(contract, 404, {
          error: `Issue not found in the configured ${label} test project.`,
        });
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
          const item = yield* sourceIssueItemSteps(q, {
            workspaceId,
            instance: tracker.instance,
            issue: issue.id,
          });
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
      return send(contract, 200, {
        identifier,
        url,
        tracker: label,
        delegated: issue.delegated,
        pawsUrl: run ? dashboardIssuePath(identifier) : null,
        phase: run?.phase ?? null,
        sessionStartedAt: run?.startedAt ?? null,
      });
    } catch (error) {
      if (error instanceof ContractResponseError) throw error;
      return send(contract, 503, { error: "Issue VM diagnostics could not be read. Try again." });
    }
  };
}

export type IssueVmDebug = ReturnType<typeof createIssueVmDebug>;
