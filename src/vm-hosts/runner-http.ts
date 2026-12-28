import { z } from "zod";
import {
  createRunnerEnrollmentSteps,
  getRunnerSteps,
  hostIssueVmsAwaitingEnrollmentSteps,
  liveHostIssueVmsSteps,
  markIssueVmTokenMintedSteps,
  recordVmHostDisksSteps,
  reportHostIssueVmUnitsSteps,
  vmHostMachineSteps,
  type Db,
  type Q,
} from "../db";
import { journalCaught } from "../journal";
import { readWebhookBody } from "../webhook-body";
import { workspaceId, workspaceSecret, workspaceTokenHash } from "../workspace";
import { hostIssueVmSize, vmHostSlots } from "./slots";

type HostVm = {
  id: string;
  state: string;
  want?: "awake" | "asleep";
  token?: string;
  hold?: true;
  size?: NonNullable<ReturnType<typeof hostIssueVmSize>>;
  packages?: string[];
  agentsSha256?: string;
};

const ENROLLMENT_MS = 10 * 60_000;

export type VmHostRunnerView =
  | { vmHost: false }
  | {
      vmHost: true;
      slots: number;
      size: { vcpus: number; memoryGb: number; diskGb?: number };
      vms: HostVm[];
    };

const VmId = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

const UnitReportSchema = z.strictObject({
  running: z.array(VmId).max(254),
  refused: z
    .array(z.strictObject({ id: VmId, reason: z.string().min(1).max(300) }))
    .max(254)
    .optional(),
  sleepCheck: z.literal(true).optional(),
  disks: z.array(VmId).max(500).optional(),
});

type UnitReport = z.infer<typeof UnitReportSchema>;

function* viewSteps(
  q: Q,
  runnerId: string,
  report: UnitReport,
  now: number,
  disks: boolean,
  perItem: boolean,
) {
  const { running } = report;
  const runner = yield* getRunnerSteps(q, runnerId);
  const machine = runner ? yield* vmHostMachineSteps(q, runner.workspaceId, runnerId) : null;
  if (!machine?.host) return { vmHost: false } as VmHostRunnerView;
  yield* reportHostIssueVmUnitsSteps(q, {
    hostRunnerId: runnerId,
    running,
    refused: report.refused,
    now,
  });
  if (report.disks)
    yield* recordVmHostDisksSteps(q, { runnerId, disks: report.disks, reportedAt: now });
  const { host } = machine;
  const vms = (yield* liveHostIssueVmsSteps(q, runnerId))
    .filter(({ spec }) => disks || !spec)
    .map(({ id, state, want, spec, agentsSha256 }): HostVm => {
      const size = spec && perItem ? hostIssueVmSize(spec, host) : null;
      return {
        id,
        state,
        ...(want === "asleep" && report.sleepCheck !== true ? {} : { want }),
        ...(state === "creating" && agentsSha256 ? { agentsSha256 } : {}),
        ...(spec && (size ? { size, packages: spec.packages } : { hold: true })),
      };
    });
  const size = { vcpus: machine.host.vmVcpus, memoryGb: machine.host.vmMemoryGb };
  if (!disks)
    return {
      vmHost: true,
      slots: vmHostSlots(machine, machine.host).slots,
      size,
      vms,
    } as VmHostRunnerView;
  const tokens = yield* enrollmentTokensSteps(q, runnerId, running, now, perItem);
  return {
    vmHost: true,
    slots: perItem ? (machine.host.slotCap ?? 254) : vmHostSlots(machine, machine.host).slots,
    size: { ...size, diskGb: machine.host.vmDiskGb },
    vms: vms.map((vm) => {
      if (vm.hold) return vm;
      const token = tokens.get(vm.id);
      if (token === null) return { ...vm, hold: true };
      return token === undefined ? vm : { ...vm, token };
    }),
  } as VmHostRunnerView;
}

function* enrollmentTokensSteps(
  q: Q,
  hostRunnerId: string,
  running: string[],
  now: number,
  perItem: boolean,
) {
  const tokens = new Map<string, string | null>();
  for (const vm of yield* hostIssueVmsAwaitingEnrollmentSteps(q, hostRunnerId)) {
    if (running.includes(vm.id) || (!perItem && vm.spec)) continue;
    if (!vm.memberUsable) {
      tokens.set(vm.id, null);
      continue;
    }
    const token = workspaceSecret();
    try {
      yield* createRunnerEnrollmentSteps(q, {
        id: workspaceId(now),
        tokenHash: workspaceTokenHash(token),
        workspaceId: vm.workspaceId,
        userId: vm.memberUserId,
        name: `paws-vm-${vm.id.toLowerCase()}`,
        expiresAt: now + ENROLLMENT_MS,
        now,
        issueVmId: vm.id,
      });
    } catch (error) {
      journalCaught(error, "vm-hosts.enrollmentTokensSteps", null);
      tokens.set(vm.id, null);
      continue;
    }
    yield* markIssueVmTokenMintedSteps(q, { id: vm.id, now });
    tokens.set(vm.id, token);
  }
  return tokens;
}

export async function handleVmHostRunnerRequest(
  request: Request,
  runnerId: string,
  db: Db,
  now: () => number = Date.now,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/v1/issue-vms") return null;
  const disks = url.searchParams.get("disks") === "1";
  const perItem = disks && url.searchParams.get("resources") === "1";
  if (request.method !== "POST") return Response.json({ error: "Use POST." }, { status: 405 });
  const body = await readWebhookBody(request, 65_536);
  if (body instanceof Response) return body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return Response.json({ error: "The unit report is not JSON." }, { status: 400 });
  }
  const report = UnitReportSchema.safeParse(parsed);
  if (!report.success)
    return Response.json({ error: "The unit report is not valid." }, { status: 400 });
  return Response.json(
    await db.transaction((q) => viewSteps(q, runnerId, report.data, now(), disks, perItem)),
  );
}
