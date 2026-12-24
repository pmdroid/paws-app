import {
  auditWorkspaceAccessSteps,
  memberVmReportedSizesSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceUserContactSteps,
  type Db,
  type MemberVmReportedSize,
} from "../db";
import { vmProviderInfo } from "../config";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import {
  listDeletableMemberVms,
  MEMBER_VM_DELETE_STEPS,
  MemberVmDeleteDenied,
  MemberVmMissing,
  startMemberVmDelete,
  type MemberVm,
  type MemberVmBlockingTask,
  type MemberVmDeleteStep,
} from "./store";

export type MemberVmDeleteStepView = {
  step: MemberVmDeleteStep;
  state: "done" | "running" | "failed" | "pending";
  elapsedMs: number | null;
};

export type MemberVmDeleteView = {
  step: MemberVmDeleteStep;
  failure: string | null;
  blocked: MemberVmBlockingTask[];
  force: boolean;
  steps: MemberVmDeleteStepView[];
};

export type MemberVmView = {
  id: string;
  vmName: string;
  pool: string | null;
  provider: string;
  providerLabel?: string;
  installed?: boolean;
  providerVmId?: string | null;
  userId: string;
  ownerName: string | null;
  step: MemberVm["step"];
  failure: string | null;
  runnerId: string | null;
  size: MemberVmReportedSize | null;
  deleting: MemberVmDeleteView | null;
};

export type MemberVmResponse = { vms: MemberVmView[] };

type StoredVm = Omit<MemberVm, "provider"> & { provider: string };

export function memberVmView(
  row: StoredVm,
  now: number,
  ownerName: string | null = null,
  size: MemberVmReportedSize | null = null,
  admin = false,
): MemberVmView {
  const info = vmProviderInfo(row.provider);
  return {
    ...(info
      ? { providerLabel: info.label }
      : { installed: false, ...(admin ? { providerVmId: row.providerVmId } : {}) }),
    id: row.id,
    vmName: row.vmName,
    pool: row.pool,
    provider: row.provider,
    userId: row.userId,
    ownerName,
    step: row.step,
    failure: row.failure,
    runnerId: row.runnerId ?? row.deleteRunnerId,
    size,
    deleting: deleteView(row, now),
  };
}

function deleteView(row: StoredVm, now: number): MemberVmDeleteView | null {
  if (row.deleteStep === null) return null;
  const began = parseRecord(row.deleteAt);
  const current = MEMBER_VM_DELETE_STEPS.indexOf(row.deleteStep);
  const failed = row.deleteFailure !== null;
  const steps = MEMBER_VM_DELETE_STEPS.map((step, index): MemberVmDeleteStepView => {
    if (index < current) {
      const start = began[step];
      const end = began[MEMBER_VM_DELETE_STEPS[index + 1]!];
      return {
        step,
        state: "done",
        elapsedMs: start !== undefined && end !== undefined ? Math.max(0, end - start) : null,
      };
    }
    if (index > current) return { step, state: "pending", elapsedMs: null };
    const started = row.deleteStepStartedAt;
    return {
      step,
      state: failed ? "failed" : "running",
      elapsedMs: started === null ? null : Math.max(0, (failed ? row.updatedAt : now) - started),
    };
  });
  return {
    step: row.deleteStep,
    failure: row.deleteFailure,
    blocked: parseBlocked(row.deleteBlocked),
    force: row.deleteForce === 1,
    steps,
  };
}

function parseRecord(text: string | null): Record<string, number> {
  try {
    const value: unknown = JSON.parse(text ?? "{}");
    if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, number] => typeof entry[1] === "number",
      ),
    );
  } catch (caughtError1) {
    journalCaught(caughtError1, "http.parseRecord.parse", null);
    return {};
  }
}

function parseBlocked(text: string | null): MemberVmBlockingTask[] {
  try {
    const value: unknown = JSON.parse(text ?? "[]");
    return Array.isArray(value) ? (value as MemberVmBlockingTask[]) : [];
  } catch (caughtError2) {
    journalCaught(caughtError2, "http.parseBlocked.parse", null);
    return [];
  }
}

const LIST_PATH = "/api/runners/vm";
const DELETE_PATH = "/api/runners/vm/delete";
const MAX_BODY = 4096;

export function createMemberVmHttp(options: { store: Db; now?: () => number }) {
  const { store } = options;
  const now = options.now ?? Date.now;
  return async function memberVmHttp(
    request: Request,
    principal: WorkspacePrincipal,
  ): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (path !== LIST_PATH && path !== DELETE_PATH) return null;
    const method = request.method;
    if (method !== (path === LIST_PATH ? "GET" : "POST"))
      return json({ error: "Method not allowed." }, 405);
    const member = { workspaceId: principal.workspaceId, userId: principal.userId };
    const current = await store.run((q) =>
      workspaceMemberSteps(q, member.workspaceId, member.userId),
    );
    if (!workspaceMemberUsable(current))
      return json({ error: "Only active workspace members can see member VMs." }, 403);
    const admin = isWorkspaceAdmin(current.role);
    if (path === DELETE_PATH && !admin) {
      await store.run((q) =>
        auditWorkspaceAccessSteps(q, {
          ...member,
          action: "member_vm.refused",
          subject: `Refused ${path} for a non-admin`,
          now: now(),
        }),
      );
      return json({ error: "Ask a workspace admin to delete this VM." }, 403);
    }
    const at = now();
    try {
      if (path === DELETE_PATH) {
        const body = await deleteBody(request);
        if (body === null)
          return json({ error: "Send the VM id and an optional force flag as JSON." }, 400);
        await startMemberVmDelete(store, { ...member, ...body, now: at });
      }
      const rows = await listDeletableMemberVms(store, member);
      const sizes = await store.run((q) =>
        memberVmReportedSizesSteps(
          q,
          member.workspaceId,
          rows.map((row) => row.id),
        ),
      );
      const vms: MemberVmView[] = [];
      for (const row of rows)
        vms.push(
          memberVmView(row, at, await memberName(store, row.userId), sizes.get(row.id), admin),
        );
      return json({ vms } satisfies MemberVmResponse);
    } catch (error) {
      journalCaught(error, "http.createMemberVmHttp.delete", null);
      if (error instanceof MemberVmDeleteDenied) return json({ error: error.message }, 403);
      if (error instanceof MemberVmMissing) return json({ error: error.message }, 404);
      const message = error instanceof Error ? error.message : "The VM request failed.";
      return json({ error: message }, 409);
    }
  };
}

async function memberName(store: Db, userId: string): Promise<string | null> {
  return (await store.run((q) => workspaceUserContactSteps(q, userId)))?.name ?? null;
}

async function jsonRecord(
  request: Request,
  keys: readonly string[],
): Promise<Record<string, unknown> | null> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) return null;
  const text = await request.text().catch((caughtError4) => {
    journalCaught(caughtError4, "http.jsonRecord.text", null);
    return null;
  });
  if (text === null || text.length > MAX_BODY) return null;
  let value: unknown;
  try {
    value = JSON.parse(text.trim() === "" ? "{}" : text);
  } catch (caughtError5) {
    journalCaught(caughtError5, "http.jsonRecord.parse", null);
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return Object.keys(record).every((key) => keys.includes(key)) ? record : null;
}

async function deleteBody(request: Request): Promise<{ id: string; force: boolean } | null> {
  const record = await jsonRecord(request, ["id", "force"]);
  if (record === null) return null;
  const { id, force } = record;
  if (typeof id !== "string" || id.length === 0 || id.length > 80) return null;
  if (force !== undefined && typeof force !== "boolean") return null;
  return { id, force: force === true };
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}
