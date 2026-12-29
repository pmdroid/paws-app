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
  saveIssueVmMemberLimitSteps,
  saveIssueVmSpendSettingsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type IssueVmGrant,
  type IssueVmSpendSettings,
  type Q,
} from "../db";
import { journalCaught } from "../journal";
import { json, localRequest, readJson, sameToken } from "../settings";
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
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const scope = isWorkspaceAdmin(principal.role) ? undefined : sessionIds;
  const failedSince = Date.now() - DAY;
  const { workspaceId, userId } = principal;
  const { vms, allowance } = await db.run(function* (q) {
    return {
      vms: yield* listIssueVmsSteps(q, workspaceId, failedSince, scope),
      allowance: yield* ownAllowanceSteps(q, { workspaceId, memberUserId: userId, at: Date.now() }),
    };
  });
  return json({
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

function parseGrant(body: unknown, now: number): GrantInput | string {
  if (typeof body !== "object" || body === null) return "Expected a JSON object";
  const { memberUserId, limit, endsAt } = body as Record<string, unknown>;
  if (typeof memberUserId !== "string" || memberUserId === "") return "memberUserId is required";
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 50)
    return "limit must be a whole number from 1 to 50";
  const ends = typeof endsAt === "string" ? Date.parse(endsAt) : endsAt;
  if (typeof ends !== "number" || !Number.isSafeInteger(ends))
    return "endsAt must be a time in milliseconds or an ISO date";
  if (ends <= now) return "endsAt must be in the future";
  if (ends > now + MAX_GRANT_DAYS * DAY)
    return `endsAt must be at most ${MAX_GRANT_DAYS} days ahead`;
  return { memberUserId, limit, endsAt: ends };
}

const MAX_USD = 1_000_000;

function amount(value: unknown, name: string): number | string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_USD)
    return `${name} must be a number of US dollars from 0 to ${MAX_USD}`;
  return value;
}

function parseSpend(body: unknown): IssueVmSpendSettings | string {
  if (typeof body !== "object" || body === null) return "Expected a JSON object";
  const { monthlyLimitUsd } = body as Record<string, unknown>;
  if (monthlyLimitUsd === undefined) return "Expected monthlyLimitUsd";
  const limit = amount(monthlyLimitUsd, "monthlyLimitUsd");
  return typeof limit === "string" ? limit : { monthlyLimitUsd: limit };
}

async function handleSpend(request: Request, options: IssueVmHttpOptions, now: number) {
  const { db, principal } = options;
  const { workspaceId, userId } = principal;
  const own = new URL(request.url).pathname === ISSUE_VM_OWN_SPEND_PATH;
  function* current(q: Q) {
    if (own)
      return yield* issueVmMemberSpendSteps(q, { workspaceId, memberUserId: userId, at: now });
    const spend = yield* issueVmSpendSteps(q, { workspaceId, at: now });
    return { ...spend, catalog: issueVmCatalog(q.vmProviders ?? []) };
  }
  const read = () => db.run(current);
  if (request.method === "GET") return json(await read());
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let changes: IssueVmSpendSettings | string;
  try {
    changes = parseSpend(await readJson(request));
  } catch (error) {
    journalCaught(error, "issue-vm.handleSpend.parse", null);
    changes = "Expected a JSON body";
  }
  if (typeof changes === "string") return json({ error: changes }, 400);
  const update = changes;
  const saved = await db.transaction(function* (q) {
    if (own)
      yield* saveIssueVmMemberLimitSteps(q, { workspaceId, memberUserId: userId, ...update, now });
    else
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
      action: own ? "settings.issue_vm_own_spend" : "settings.issue_vm_spend",
      // Security: Admins read the audit log, and a member's own limit is only theirs to see.
      subject: own
        ? "Changed their own monthly cloud VM limit"
        : `Set issue VM spend: ${JSON.stringify(update)}`,
      now,
    });
    return yield* current(q);
  });
  return json(saved);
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
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Issue VM grants are only available on the local Paws origin" }, 403);
  const { db, principal } = options;
  const now = (options.now ?? Date.now)();
  if (path !== ISSUE_VM_OWN_SPEND_PATH && !isWorkspaceAdmin(principal.role))
    return json({ error: "Only workspace admins can see and change issue VM settings." }, 403);
  if (path === ISSUE_VM_MEMBERS_PATH) {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return json(await db.run((q) => membersSteps(q, principal.workspaceId, now)));
  }
  if (path === ISSUE_VM_ORDER_PATH) {
    const { workspaceId, userId } = principal;
    if (request.method === "GET")
      return json(await db.run((q) => providerOrderSteps(q, workspaceId)));
    if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
    if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
      return json({ error: "CSRF token missing" }, 403);
    const order = await readJson(request).catch(() => null);
    const saved = await db.transaction(function* (q) {
      if (!isProviderOrder(q, order)) return false;
      yield* saveProviderOrderSteps(q, workspaceId, userId, order, now);
      return true;
    });
    if (!saved) return json({ error: "List each cloud VM provider once." }, 400);
    return json(order);
  }
  if (path === ISSUE_VM_SPEND_PATH || path === ISSUE_VM_OWN_SPEND_PATH)
    return handleSpend(request, options, now);
  const revoking = GRANT_PATH.exec(path)?.[1];
  if (request.method !== (revoking === undefined ? "POST" : "DELETE"))
    return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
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
    if (revoked === null) return json({ error: "No active issue VM grant with that id" }, 404);
    return json({ grant: view(revoked) });
  }
  let input: GrantInput | string;
  try {
    input = parseGrant(await readJson(request), now);
  } catch (error) {
    journalCaught(error, "issue-vm.handleIssueVmGrantRequest.parse", null);
    input = "Expected a JSON body";
  }
  if (typeof input === "string") return json({ error: input }, 400);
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
  if (created === null) return json({ error: "That person is not a workspace member" }, 404);
  return json({ grant: created }, 201);
}
