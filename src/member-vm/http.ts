import {
  auditWorkspaceAccessSteps,
  memberVmByIdSteps,
  memberVmReportedSizesSteps,
  memberVmsForMemberSteps,
  setMemberVmPoolSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceUserContactSteps,
  type Db,
  type MemberVmReportedSize,
} from "../db";
import { MEMBER_VM_PROVIDERS, type MemberVmProviderName } from "../config";
import { journalCaught } from "../journal";
import {
  isExeDevPoolName,
  isProvisioningError,
  type ExeDev,
  type ExeDevPool,
  type ExeDevVmSize,
  type VmProviderId,
} from "../provisioning";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import {
  listDeletableMemberVms,
  mayDeleteMemberVmSteps,
  MEMBER_VM_DELETE_STEPS,
  MemberVmDeleteDenied,
  MemberVmLimitReached,
  MemberVmMissing,
  retryMemberVm,
  startMemberVm,
  startMemberVmDelete,
  unfinishedMemberVm,
  type MemberVm,
  type MemberVmBlockingTask,
  type MemberVmDeleteStep,
} from "./store";
import type { VmProviderUsability } from "./usable";

/** The steps the Runners page shows. `ready` is the end of the last one, not a step of its own. */
export const MEMBER_VM_PROGRESS_STEPS = ["create", "install", "enroll", "health"] as const;
export type MemberVmProgressStep = (typeof MEMBER_VM_PROGRESS_STEPS)[number];

export type MemberVmStepView = {
  step: MemberVmProgressStep;
  state: "done" | "running" | "failed" | "pending";
  /** How long the step took, or has run so far. Null before it starts or when not recorded. */
  elapsedMs: number | null;
};

export type MemberVmDeleteStepView = {
  step: MemberVmDeleteStep;
  state: MemberVmStepView["state"];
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
  /** The pool chosen in Create VM or moved to. Null: `[member_vm] pool` when it was created. */
  pool: string | null;
  provider: MemberVm["provider"];
  userId: string;
  ownerName: string | null;
  step: MemberVm["step"];
  failure: string | null;
  runnerId: string | null;
  size: MemberVmReportedSize | null;
  steps: MemberVmStepView[];
  deleting: MemberVmDeleteView | null;
};

type MemberVmCreationProvider = { id: MemberVmProviderName; label: string };

/** What `GET /api/runners/vm` and the two POST routes answer. */
export type MemberVmResponse =
  | { available: false }
  | {
      available: true;
      vm: MemberVmView | null;
      vms: MemberVmView[];
      creationProvider?: MemberVmCreationProvider;
      /** The size and pool Create VM asks exe.dev for. Absent when saved settings cannot be read. */
      size?: ExeDevVmSize;
    };

/** What `GET /api/runners/vm/pools` answers: exe.dev's `pool list`. */
export type MemberVmPoolsResponse = { available: false } | { available: true; pools: ExeDevPool[] };

export function memberVmView(
  row: MemberVm,
  now: number,
  ownerName: string | null = null,
  size: MemberVmReportedSize | null = null,
): MemberVmView {
  const began: Record<MemberVm["step"], number | null> = {
    create: row.createdAt,
    install: row.installAt,
    enroll: row.enrollAt,
    health: row.healthAt,
    ready: row.readyAt,
  };
  const order = ["create", "install", "enroll", "health", "ready"] as const;
  const current = order.indexOf(row.step);
  const steps = MEMBER_VM_PROGRESS_STEPS.map((step, index): MemberVmStepView => {
    if (index < current) {
      const start = began[step];
      const end = began[order[index + 1]!];
      return {
        step,
        state: "done",
        elapsedMs: start !== null && end !== null ? Math.max(0, end - start) : null,
      };
    }
    if (index > current) return { step, state: "pending", elapsedMs: null };
    const failed = row.failure !== null;
    return {
      step,
      state: failed ? "failed" : "running",
      elapsedMs: Math.max(0, (failed ? row.updatedAt : now) - row.stepStartedAt),
    };
  });
  return {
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
    steps,
    deleting: deleteView(row, now),
  };
}

function deleteView(row: MemberVm, now: number): MemberVmDeleteView | null {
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

const ROUTES = new Set([
  "/api/runners/vm",
  "/api/runners/vm/retry",
  "/api/runners/vm/delete",
  "/api/runners/vm/pools",
  "/api/runners/vm/pool",
]);
const MAX_BODY = 4096;

/**
 * `GET /api/runners/vm`, `POST /api/runners/vm` (`{ memberUserId, provider, pool? }`), `POST
 * /api/runners/vm/retry`, `/delete`, `GET /api/runners/vm/pools` (exe.dev's `pool list`) and
 * `POST /api/runners/vm/pool` (`pool adopt`). The server checks the workspace session and CSRF
 * before this runs; this refuses inactive members, and every POST from a non-admin. When managed runners are unavailable every
 * route answers `{ available: false }`.
 */
export function createMemberVmHttp(options: {
  store: Db;
  available: () => boolean | Promise<boolean>;
  /** The VM size from Settings. */
  size?: () => ExeDevVmSize;
  provider?: () => VmProviderId | Promise<VmProviderId>;
  creationProvider?: () => Promise<MemberVmCreationProvider | null>;
  usable?: (provider: VmProviderId) => Promise<VmProviderUsability>;
  /** For `pool list` and `pool adopt`. Without it the pool routes answer 404. */
  exeDev?: Pick<ExeDev, "listPools" | "adoptVm">;
  now?: () => number;
}) {
  const { store } = options;
  const now = options.now ?? Date.now;
  return async function memberVmHttp(
    request: Request,
    principal: WorkspacePrincipal,
  ): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (!ROUTES.has(path)) return null;
    const method = request.method;
    const allowed =
      path === "/api/runners/vm"
        ? ["GET", "POST"]
        : path === "/api/runners/vm/pools"
          ? ["GET"]
          : ["POST"];
    if (!allowed.includes(method)) return json({ error: "Method not allowed." }, 405);
    const pools = options.exeDev;
    if (pools === undefined && path.startsWith("/api/runners/vm/pool")) return null;
    const current = await store.run((q) =>
      workspaceMemberSteps(q, principal.workspaceId, principal.userId),
    );
    if (!workspaceMemberUsable(current))
      return json(
        {
          error:
            path === "/api/runners/vm/delete"
              ? "Only active workspace members can delete a VM."
              : path === "/api/runners/vm/pool"
                ? "Only active workspace members can move a VM."
                : "Only workspace members can create a VM.",
        },
        403,
      );
    if (method === "POST" && !isWorkspaceAdmin(current.role)) {
      await store.run((q) =>
        auditWorkspaceAccessSteps(q, {
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          action: "member_vm.refused",
          subject: `Refused ${path} for a non-admin`,
          now: now(),
        }),
      );
      return json({ error: "Only workspace admins create or change runner VMs" }, 403);
    }
    const available = await Promise.resolve()
      .then(() => options.available())
      .catch((caughtError3) => {
        journalCaught(caughtError3, "http.createMemberVmHttp.then", null);
        return false;
      });
    if (!available) return json({ available: false } satisfies MemberVmResponse);
    const member = { workspaceId: principal.workspaceId, userId: principal.userId };
    const at = now();
    if (pools !== undefined && path === "/api/runners/vm/pools") {
      if (((await options.provider?.()) ?? "exe-dev") !== "exe-dev")
        return json({ available: false } satisfies MemberVmPoolsResponse);
      try {
        return json({
          available: true,
          pools: await pools.listPools(),
        } satisfies MemberVmPoolsResponse);
      } catch (error) {
        journalCaught(error, "http.createMemberVmHttp.listPools", null);
        return exeDevError(error, "exe.dev did not list its pools.");
      }
    }
    try {
      if (method === "POST" && path === "/api/runners/vm") {
        const body = await createBody(request);
        if (body === null)
          return json(
            {
              error:
                "Send the member's memberUserId, selected VM plugin provider, and optional exe.dev pool as JSON.",
            },
            400,
          );
        const owner = await store.run((q) =>
          workspaceMemberSteps(q, principal.workspaceId, body.memberUserId),
        );
        if (!workspaceMemberUsable(owner))
          return json({ error: "memberUserId must name an active workspace member." }, 400);
        const provider = body.provider;
        if ((await options.provider?.()) !== provider)
          return json({ error: "The selected VM plugin changed. Refresh and try again." }, 409);
        if (body.pool !== undefined && provider !== "exe-dev")
          return json({ error: "Only the exe.dev plugin supports named pools." }, 400);
        const usable = (await options.usable?.(provider)) ?? { usable: true };
        if (!usable.usable) return json({ error: usable.reason }, 409);
        if ((await options.creationProvider?.())?.id !== provider)
          return json({ error: "The selected VM plugin changed. Refresh and try again." }, 409);
        await startMemberVm(store, {
          workspaceId: member.workspaceId,
          userId: body.memberUserId,
          ...(body.pool === undefined ? {} : { pool: body.pool }),
          provider,
          now: at,
        });
      } else if (pools !== undefined && path === "/api/runners/vm/pool") {
        const body = await poolBody(request);
        if (body === null)
          return json({ error: "Send the VM id and an exe.dev pool as JSON." }, 400);
        const row = await store.run((q) => memberVmByIdSteps(q, body.id));
        if (row === null || row.workspaceId !== member.workspaceId) throw new MemberVmMissing();
        if (!(await store.run((q) => mayDeleteMemberVmSteps(q, row, member))))
          return json({ error: "Only the VM's owner or a workspace admin can move it." }, 403);
        if (row.deleteStep !== null) return json({ error: "This VM is being deleted." }, 409);
        if (row.provider !== "exe-dev")
          return json({ error: "Only the exe.dev plugin supports named pools." }, 400);
        try {
          await pools.adoptVm(row.vmName, body.pool);
        } catch (error) {
          journalCaught(error, "http.createMemberVmHttp.adoptVm", null);
          return exeDevError(error, `exe.dev did not move ${row.vmName}.`);
        }
        await store.run((q) => setMemberVmPoolSteps(q, row.id, body.pool, now()));
      } else if (path === "/api/runners/vm/retry") {
        const body = await retryBody(request);
        if (body === null) return json({ error: "Send an optional VM id as JSON." }, 400);
        const row =
          body.id === undefined ? null : await store.run((q) => memberVmByIdSteps(q, body.id!));
        const userId = row?.workspaceId === member.workspaceId ? row.userId : member.userId;
        await retryMemberVm(store, { ...member, userId, ...body, now: at });
      } else if (path === "/api/runners/vm/delete") {
        const body = await deleteBody(request);
        if (body === null)
          return json({ error: "Send the VM id and an optional force flag as JSON." }, 400);
        await startMemberVmDelete(store, { ...member, ...body, now: at });
      }
      const own = unfinishedMemberVm(
        await store.run((q) => memberVmsForMemberSteps(q, member.workspaceId, member.userId)),
      );
      const size = readSize(options.size);
      const rows = await listDeletableMemberVms(store, member);
      const ids = rows.map((row) => row.id);
      if (own !== null) ids.push(own.id);
      const sizes = await store.run((q) => memberVmReportedSizesSteps(q, member.workspaceId, ids));
      const vms: MemberVmView[] = [];
      for (const row of rows)
        vms.push(memberVmView(row, at, await memberName(store, row.userId), sizes.get(row.id)));
      const creationProvider = isWorkspaceAdmin(current.role)
        ? await options.creationProvider?.()
        : null;
      return json({
        available: true,
        ...(creationProvider == null ? {} : { creationProvider }),
        vm: own === null ? null : memberVmView(own, at, null, sizes.get(own.id)),
        vms,
        ...(size === null ? {} : { size }),
      } satisfies MemberVmResponse);
    } catch (error) {
      journalCaught(error, "http.createMemberVmHttp.startMemberVm", null);
      if (error instanceof MemberVmDeleteDenied || error instanceof MemberVmLimitReached)
        return json({ error: error.message }, 403);
      if (error instanceof MemberVmMissing) return json({ error: error.message }, 404);
      const message = error instanceof Error ? error.message : "The VM request failed.";
      return json({ error: message }, /membership/i.test(message) ? 403 : 409);
    }
  };
}

function readSize(read: (() => ExeDevVmSize) | undefined): ExeDevVmSize | null {
  if (read === undefined) return null;
  try {
    return read();
  } catch (caughtError6) {
    journalCaught(caughtError6, "http.readSize", null, "Create VM reports the config error");
    return null;
  }
}

/** exe.dev's refusal in its own words, as the client words it; 403 when the token may not. */
function exeDevError(error: unknown, fallback: string): Response {
  if (!isProvisioningError(error)) return json({ error: fallback }, 502);
  return json({ error: error.message }, error.code === "unauthorized" ? 403 : 502);
}

async function memberName(store: Db, userId: string): Promise<string | null> {
  return (await store.run((q) => workspaceUserContactSteps(q, userId)))?.name ?? null;
}

async function createBody(
  request: Request,
): Promise<{ memberUserId: string; pool?: string; provider: MemberVmProviderName } | null> {
  const record = await jsonRecord(request, ["memberUserId", "pool", "provider"]);
  if (record === null) return null;
  const { memberUserId, pool, provider } = record;
  if (typeof memberUserId !== "string" || memberUserId.length === 0 || memberUserId.length > 80)
    return null;
  const selected = MEMBER_VM_PROVIDERS.find((id) => id === provider);
  if (selected === undefined) return null;
  if (pool !== undefined && !isExeDevPoolName(pool)) return null;
  return {
    memberUserId,
    ...(pool === undefined ? {} : { pool }),
    provider: selected,
  };
}

async function retryBody(request: Request): Promise<{ id?: string } | null> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) return {};
  const record = await jsonRecord(request, ["id"]);
  if (record === null) return null;
  const { id } = record;
  if (id === undefined) return {};
  return typeof id === "string" && id.length > 0 && id.length <= 80 ? { id } : null;
}

async function poolBody(request: Request): Promise<{ id: string; pool: string } | null> {
  const record = await jsonRecord(request, ["id", "pool"]);
  if (record === null) return null;
  const { id, pool } = record;
  if (typeof id !== "string" || id.length === 0 || id.length > 80) return null;
  return isExeDevPoolName(pool) ? { id, pool } : null;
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
