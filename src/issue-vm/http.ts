import { send, readBody, ContractBodyError } from "../http-contract";
import { issueVmContracts as routes, MAX_USD } from "./http-contracts";
import { issueVmAllowanceSteps } from "./admission";
import { isProviderOrder, providerOrderSteps, saveProviderOrderSteps } from "./provider-order";
import { issueVmProviderPhase } from "./phase";
import { configFromSections, issueVmSettings } from "../config";
import {
  activeIssueVmGrantsSteps,
  auditWorkspaceAccessSteps,
  failingIssueVmDeletesSteps,
  insertIssueVmGrantSteps,
  issueVmsInUseSteps,
  issueVmStateCountsSteps,
  listIssueVmsSteps,
  listWorkspaceMembersSteps,
  readSettingSectionsSteps,
  revokeIssueVmGrantSteps,
  saveIssueVmSpendSettingsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type IssueVmGrant,
  type IssueVmSpendSettings,
  type Q,
} from "../db";
import { journalCaught } from "../journal";
import { localRequest, sameToken } from "../settings";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { issueVmCatalog, issueVmProviderLabel } from "./resources";
import { DEFAULT_MONTHLY_LIMIT_USD, issueVmMemberSpendSteps, issueVmSpendSteps } from "./spend";

export const ISSUE_VMS_PATH = "/api/runners/issue-vms";
export const ISSUE_VM_MEMBERS_PATH = "/api/settings/issue-vm/members";
export const ISSUE_VM_GRANTS_PATH = "/api/settings/issue-vm/grants";
export const ISSUE_VM_ORDER_PATH = "/api/settings/issue-vm/provider-order";
export const ISSUE_VM_SPEND_PATH = "/api/settings/issue-vm/spend";
export const ISSUE_VM_OWN_SPEND_PATH = "/api/settings/issue-vm/own-spend";
const GRANT_PATH = /^\/api\/settings\/issue-vm\/grants\/([0-9A-Za-z]+)$/;

const DAY = 86_400_000;
const MAX_GRANT_DAYS = 90;

export type IssueVmGrantView = Omit<IssueVmGrant, "workspaceId">;

export type IssueVmMemberView = {
  userId: string;
  name: string | null;
  role: string;
  inUse: { creating: number; awake: number; asleep: number; total: number };
  limit: number;
  grant: IssueVmGrantView | null;
};

type Providers = readonly { id: string; label: string }[];
export type IssueVmHttpOptions = {
  db: Db;
  principal: WorkspacePrincipal;
  csrfToken: string;
  trustedOrigin?: string;
  now?: () => number;
};

export type IssueVmAllowanceView = { inUse: number; limit: number; grantEndsAt: number | null };

function* ownAllowanceSteps(
  q: Q,
  input: { workspaceId: string; memberUserId: string; at: number },
) {
  const grant = (yield* activeIssueVmGrantsSteps(q, input)).find(
    ({ memberUserId }) => memberUserId === input.memberUserId,
  );
  return {
    inUse: yield* issueVmsInUseSteps(q, input),
    limit: yield* issueVmAllowanceSteps(q, input),
    grantEndsAt: grant?.endsAt ?? null,
  } satisfies IssueVmAllowanceView as IssueVmAllowanceView;
}

export async function handleIssueVmListRequest(
  request: Request,
  db: Db,
  principal: WorkspacePrincipal,
  sessionIds: readonly string[],
  providers: Providers = [],
): Promise<Response> {
  if (request.method !== "GET") return send(routes.list, 405, { error: "Method not allowed" });
  const scope = isWorkspaceAdmin(principal.role) ? undefined : sessionIds;
  const personal = scope !== undefined || new URL(request.url).searchParams.get("own") === "1";
  const failedSince = Date.now() - DAY;
  const { workspaceId, userId } = principal;
  const { vms, allowance } = await db.run(function* (q) {
    return {
      vms: yield* listIssueVmsSteps(
        q,
        workspaceId,
        failedSince,
        scope,
        personal ? userId : undefined,
      ),
      allowance: yield* ownAllowanceSteps(q, { workspaceId, memberUserId: userId, at: Date.now() }),
    };
  });
  return send(routes.list, 200, {
    allowance,
    vms: vms.map(({ generation, providerProgress, providerVmId, memberUserId, ...row }) => {
      const vm = {
        ...row,
        own: memberUserId === userId,
        ...issueVmProviderLabel(row.provider, providers),
        ...(row.provider === "host" || providers.some(({ id }) => id === row.provider)
          ? {}
          : { installed: false, ...(scope === undefined ? { providerVmId } : {}) }),
      };
      const progress = issueVmProviderPhase({
        ...vm,
        generation,
        providerProgress,
        provider: vm.provider as Parameters<typeof issueVmProviderPhase>[0]["provider"],
        state: vm.state as Parameters<typeof issueVmProviderPhase>[0]["state"],
        operation: vm.operation as Parameters<typeof issueVmProviderPhase>[0]["operation"],
      });
      if (personal)
        return {
          identifier: row.identifier!,
          title: row.title,
          state: row.state,
          stateSince: row.stateSince,
          own: true,
          phase: progress?.phase,
          installed: vm.installed,
        };
      return progress ? { ...vm, phase: progress.phase, detail: progress.detail } : vm;
    }),
  });
}

export function isIssueVmGrantPath(path: string): boolean {
  return (
    path === ISSUE_VM_MEMBERS_PATH ||
    path === ISSUE_VM_GRANTS_PATH ||
    path === ISSUE_VM_ORDER_PATH ||
    path === ISSUE_VM_SPEND_PATH ||
    path === ISSUE_VM_OWN_SPEND_PATH ||
    GRANT_PATH.test(path)
  );
}

function view({ workspaceId: _workspaceId, ...grant }: IssueVmGrant): IssueVmGrantView {
  return grant;
}

function* membersSteps(q: Q, workspaceId: string, at: number) {
  const sections = yield* readSettingSectionsSteps(q, ["issue_vm"]);
  const { perMember: defaultLimit } = issueVmSettings(configFromSections(sections).issueVm);
  const members = (yield* listWorkspaceMembersSteps(q, workspaceId)).filter(workspaceMemberUsable);
  const grants = yield* activeIssueVmGrantsSteps(q, { workspaceId, at });
  const counts = yield* issueVmStateCountsSteps(q, workspaceId);
  const failingDeletes = yield* failingIssueVmDeletesSteps(q, workspaceId);
  return {
    failingDeletes,
    members: members.map((member): IssueVmMemberView => {
      const inUse = { creating: 0, awake: 0, asleep: 0, total: 0 };
      for (const row of counts.filter((count) => count.memberUserId === member.id)) {
        if (row.state === "creating" || row.state === "awake" || row.state === "asleep")
          inUse[row.state] += row.vms;
        inUse.total += row.vms;
      }
      const grant = grants.find((candidate) => candidate.memberUserId === member.id);
      return {
        userId: member.id,
        name: member.name,
        role: member.role,
        inUse,
        limit: grant?.limit ?? defaultLimit,
        grant: grant === undefined ? null : view(grant),
      };
    }),
  };
}

type GrantInput = { memberUserId: string; limit: number; endsAt: number };

function parseGrant(
  { memberUserId, limit, endsAt: ends }: GrantInput,
  now: number,
): GrantInput | string {
  if (ends <= now) return "endsAt must be in the future";
  if (ends > now + MAX_GRANT_DAYS * DAY)
    return `endsAt must be at most ${MAX_GRANT_DAYS} days ahead`;
  return { memberUserId, limit, endsAt: ends };
}

async function handleSpend(request: Request, options: IssueVmHttpOptions, now: number) {
  const { db, principal } = options;
  const { workspaceId, userId } = principal;
  const op = request.method === "PUT" ? routes.saveSpend : routes.spend;
  function* current(q: Q) {
    const spend = yield* issueVmSpendSteps(q, { workspaceId, at: now });
    return { ...spend, catalog: issueVmCatalog(q.vmProviders ?? []) };
  }
  if (request.method === "GET") return send(op, 200, await db.run(current));
  if (request.method !== "PUT") return send(op, 405, { error: "Method not allowed" });
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(op, 403, { error: "CSRF token missing" });
  let changes: Partial<IssueVmSpendSettings> | string;
  try {
    changes = await readBody(routes.saveSpend, request, 128 * 1024);
  } catch (error) {
    journalCaught(error, "issue-vm.handleSpend.parse", null);
    const issue = error instanceof ContractBodyError ? error.issues[0] : undefined;
    changes = issue?.path.length
      ? `${String(issue.path[0])} must be a number of US dollars from 0 to ${MAX_USD}`
      : (issue?.message ?? "Expected a JSON body");
  }
  if (typeof changes === "string") return send(op, 400, { error: changes });
  const update = changes;
  const saved = await db.transaction(function* (q) {
    yield* saveIssueVmSpendSettingsSteps(q, {
      workspaceId,
      changes: update,
      defaultLimitUsd: DEFAULT_MONTHLY_LIMIT_USD,
      updatedBy: userId,
      now,
    });
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId,
      userId,
      action: "settings.issue_vm_spend",
      subject: `Set issue VM spend: ${JSON.stringify(update)}`,
      now,
    });
    return yield* current(q);
  });
  return send(op, 200, saved);
}

function describe(name: string | null, userId: string, grant: { limit: number; endsAt: number }) {
  return `${name ?? userId} (${userId}): ${grant.limit} issue VMs until ${new Date(grant.endsAt).toISOString()}`;
}

export async function handleIssueVmGrantRequest(
  request: Request,
  options: IssueVmHttpOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!isIssueVmGrantPath(path)) return null;
  const put = request.method === "PUT";
  const op =
    {
      [ISSUE_VM_MEMBERS_PATH]: routes.members,
      [ISSUE_VM_ORDER_PATH]: put ? routes.saveOrder : routes.order,
      [ISSUE_VM_SPEND_PATH]: put ? routes.saveSpend : routes.spend,
      [ISSUE_VM_OWN_SPEND_PATH]: routes.ownSpend,
      [ISSUE_VM_GRANTS_PATH]: routes.create,
    }[path] ?? routes.revoke;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, { error: "Issue VM grants are only available on the local Paws origin" });
  const { db, principal } = options;
  const now = (options.now ?? Date.now)();
  if (path !== ISSUE_VM_OWN_SPEND_PATH && !isWorkspaceAdmin(principal.role))
    return send(op, 403, { error: "Only workspace admins can see and change issue VM settings." });
  if (path === ISSUE_VM_MEMBERS_PATH) {
    if (request.method !== "GET") return send(op, 405, { error: "Method not allowed" });
    return send(op, 200, await db.run((q) => membersSteps(q, principal.workspaceId, now)));
  }
  if (path === ISSUE_VM_ORDER_PATH) {
    const { workspaceId, userId } = principal;
    if (request.method === "GET")
      return send(op, 200, await db.run((q) => providerOrderSteps(q, workspaceId)));
    if (request.method !== "PUT") return send(op, 405, { error: "Method not allowed" });
    if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
      return send(op, 403, { error: "CSRF token missing" });
    const order = await readBody(routes.saveOrder, request, 128 * 1024).catch(() => null);
    const saved = await db.transaction(function* (q) {
      if (!isProviderOrder(q, order)) return false;
      yield* saveProviderOrderSteps(q, workspaceId, userId, order, now);
      return true;
    });
    if (!saved) return send(op, 400, { error: "List each cloud VM provider once." });
    return send(op, 200, order);
  }
  if (path === ISSUE_VM_OWN_SPEND_PATH) {
    if (request.method !== "GET") return send(op, 405, { error: "Method not allowed" });
    const { workspaceId, userId: memberUserId } = principal;
    return send(
      op,
      200,
      await db.run((q) => issueVmMemberSpendSteps(q, { workspaceId, memberUserId, at: now })),
    );
  }
  if (path === ISSUE_VM_SPEND_PATH) return handleSpend(request, options, now);
  const revoking = GRANT_PATH.exec(path)?.[1];
  if (request.method !== (revoking === undefined ? "POST" : "DELETE"))
    return send(op, 405, { error: "Method not allowed" });
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(op, 403, { error: "CSRF token missing" });
  if (revoking !== undefined) {
    const revoked = await db.transaction(function* (q) {
      const grant = yield* revokeIssueVmGrantSteps(q, {
        workspaceId: principal.workspaceId,
        id: revoking,
        now,
      });
      if (grant === null) return null;
      const member = yield* workspaceMemberSteps(q, principal.workspaceId, grant.memberUserId);
      yield* auditWorkspaceAccessSteps(q, {
        workspaceId: principal.workspaceId,
        userId: principal.userId,
        action: "settings.issue_vm_grant_revoked",
        subject: `Revoked issue VM grant for ${describe(member?.name ?? null, grant.memberUserId, grant)}`,
        now,
      });
      return grant;
    });
    if (revoked === null) return send(op, 404, { error: "No active issue VM grant with that id" });
    return send(op, 200, { grant: view(revoked) });
  }
  let input: GrantInput | string;
  try {
    input = parseGrant(await readBody(routes.create, request, 128 * 1024), now);
  } catch (error) {
    journalCaught(error, "issue-vm.handleIssueVmGrantRequest.parse", null);
    const issue = error instanceof ContractBodyError ? error.issues[0] : undefined;
    input =
      issue?.path[0] === "endsAt"
        ? "endsAt must be a time in milliseconds or an ISO date"
        : (issue?.message ?? "Expected a JSON body");
  }
  if (typeof input === "string") return send(op, 400, { error: input });
  const grant = input;
  const created = await db.transaction(function* (q) {
    const member = yield* workspaceMemberSteps(q, principal.workspaceId, grant.memberUserId);
    if (!workspaceMemberUsable(member)) return null;
    const id = yield* insertIssueVmGrantSteps(q, {
      workspaceId: principal.workspaceId,
      grantedBy: principal.userId,
      now,
      ...grant,
    });
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId: principal.workspaceId,
      userId: principal.userId,
      action: "settings.issue_vm_grant",
      subject: `Granted ${describe(member.name, grant.memberUserId, grant)}`,
      now,
    });
    return { id, ...grant, grantedBy: principal.userId, createdAt: now, revokedAt: null };
  });
  if (created === null) return send(op, 404, { error: "That person is not a workspace member" });
  return send(op, 201, { grant: created });
}
