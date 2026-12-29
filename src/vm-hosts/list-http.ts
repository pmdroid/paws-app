import { send } from "../http-contract";
import { vmHostsListContract } from "./http-contracts";
import {
  listWorkspaceMembersSteps,
  liveHostIssueVmsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceVmHostsSteps,
  type Db,
  type Q,
} from "../db";
import type { WorkspacePrincipal } from "../workspace";
import { vmHostSlots } from "./slots";

export const VM_HOSTS_PATH = "/api/vm-hosts";

export type WorkspaceVmHostView = {
  id: string;
  name: string;
  status: string;
  online: boolean;
  slots: { used: number; total: number };
  vm: { vcpus: number; memoryGb: number; diskGb: number };
  addedBy: string | null;
};

export type WorkspaceVmHostsView = {
  hosts: WorkspaceVmHostView[];
};

function* listSteps(q: Q, principal: WorkspacePrincipal, now: number) {
  const { workspaceId, userId } = principal;
  if (!workspaceMemberUsable(yield* workspaceMemberSteps(q, workspaceId, userId))) return null;
  const machines = yield* workspaceVmHostsSteps(q, workspaceId);
  const online = new Set(
    (yield* workspaceVmHostsSteps(q, workspaceId, now)).map((machine) => machine.runnerId),
  );
  const names = new Map(
    (yield* listWorkspaceMembersSteps(q, workspaceId)).map((member) => [member.id, member.name]),
  );
  const hosts: WorkspaceVmHostView[] = [];
  for (const machine of machines)
    hosts.push({
      id: machine.runnerId,
      name: machine.name,
      status: machine.status,
      online: online.has(machine.runnerId),
      slots: {
        used: (yield* liveHostIssueVmsSteps(q, machine.runnerId)).length,
        total: vmHostSlots(machine, machine.host).slots,
      },
      vm: {
        vcpus: machine.host.vmVcpus,
        memoryGb: machine.host.vmMemoryGb,
        diskGb: machine.host.vmDiskGb,
      },
      addedBy: names.get(machine.ownerUserId) ?? null,
    });
  return { hosts } satisfies WorkspaceVmHostsView;
}

export async function handleVmHostsListRequest(
  request: Request,
  options: { db: Db; principal: WorkspacePrincipal; now?: () => number },
): Promise<Response | null> {
  if (new URL(request.url).pathname !== VM_HOSTS_PATH) return null;
  if (request.method !== "GET")
    return send(vmHostsListContract, 405, { error: "Method not allowed" });
  const now = (options.now ?? Date.now)();
  const listing = await options.db.run((q) => listSteps(q, options.principal, now));
  if (listing === null)
    return send(vmHostsListContract, 403, { error: "Only workspace members can see VM hosts." });
  return send(vmHostsListContract, 200, listing);
}
