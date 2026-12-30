import { vmHostContracts } from "./http-contracts";
import { send } from "../http-contract";
import {
  auditWorkspaceAccessSteps,
  deleteVmHostSteps,
  liveHostIssueVmsSteps,
  runnerHasOpenWorkSteps,
  saveVmHostSteps,
  vmHostMachineSteps,
  type Db,
  type VmHostMachine,
} from "../db";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

const VM_HOST_ROUTE = /^\/api\/runners\/([0-9A-HJKMNP-TV-Z]{26})\/vm-host$/;

export type VmHostView = {
  runnerId: string;
  vmHost: boolean;
  cpuCount: number | null;
  memoryTotalBytes: number | null;
};

export function isVmHostPath(path: string): boolean {
  return VM_HOST_ROUTE.test(path);
}

function view(machine: VmHostMachine): VmHostView {
  return {
    runnerId: machine.runnerId,
    vmHost: machine.host,
    cpuCount: machine.cpuCount,
    memoryTotalBytes: machine.memoryTotalBytes,
  };
}

export type VmHostHttpOptions = { db: Db; principal: WorkspacePrincipal; now?: () => number };

export async function handleVmHostRequest(
  request: Request,
  options: VmHostHttpOptions,
): Promise<Response | null> {
  const match = VM_HOST_ROUTE.exec(new URL(request.url).pathname);
  if (match === null) return null;
  const runnerId = match[1]!;
  const { db, principal } = options;
  const { method } = request;
  const admin = isWorkspaceAdmin(principal.role);
  const denied = { error: "Only workspace admins can set up VM hosts." };
  if (method !== "GET" && method !== "PUT" && method !== "DELETE")
    return admin
      ? Response.json({ error: "Method not allowed" }, { status: 405 })
      : Response.json(denied, { status: 403 });
  const contract = vmHostContracts[method];
  if (!admin) return send(contract, 403, denied);
  const read = () => db.run((q) => vmHostMachineSteps(q, principal.workspaceId, runnerId));
  const machine = await read();
  if (machine === null) return send(contract, 404, { error: "Runner not found." });
  if (request.method === "GET") return send(contract, 200, view(machine));
  const now = (options.now ?? Date.now)();
  const audit = { workspaceId: principal.workspaceId, userId: principal.userId, now };
  const refuse = async (error: string) => {
    await db.transaction(function* (q) {
      yield* auditWorkspaceAccessSteps(q, {
        ...audit,
        action: "settings.vm_host",
        subject: `Refused VM host ${runnerId}: ${error}`,
      });
    });
    return send(contract, 409, { error });
  };
  if (request.method === "DELETE") {
    const live = await db.run((q) => liveHostIssueVmsSteps(q, runnerId));
    if (machine.host && live.length > 0)
      return refuse("Delete this host's issue VMs before it stops hosting.");
    await db.transaction(function* (q) {
      if (!(yield* deleteVmHostSteps(q, runnerId))) return;
      yield* auditWorkspaceAccessSteps(q, {
        ...audit,
        action: "settings.vm_host",
        subject: `Removed VM host ${runnerId}`,
      });
    });
    return send(contract, 200, view((await read())!));
  }
  if (machine.host) return send(contract, 200, view(machine));
  if (machine.ownerUserId !== principal.userId)
    return refuse("Only your own idle runner can become a VM host");
  if (await db.run((q) => runnerHasOpenWorkSteps(q, runnerId, now)))
    return refuse("Wait for this runner's work to finish, or drain it first");
  await db.transaction(function* (q) {
    yield* saveVmHostSteps(q, { runnerId, updatedAt: now, updatedBy: principal.userId });
    yield* auditWorkspaceAccessSteps(q, {
      ...audit,
      action: "settings.vm_host",
      subject: `Set VM host ${runnerId}`,
    });
  });
  return send(contract, 200, view((await read())!));
}
