import { configFromSections, issueVmSettings } from "../config";
import {
  activeIssueVmGrantLimitSteps,
  activeIssueVmProviderHoldsSteps,
  ISSUE_VM_NETWORK_HOLD_STATUS,
  issueVmsInUseSteps,
  readSettingSectionsSteps,
  type Q,
} from "../db";
import { issueVmSpendCheckSteps, type IssueVmSpendCheck, type IssueVmSpendRequest } from "./spend";

export type IssueVmAdmission =
  | { ok: true }
  | { ok: false; reason: "member_limit" | "workspace_limit"; limit: number; inUse: number }
  | { ok: false; reason: "provider_hold"; message: string }
  | Exclude<IssueVmSpendCheck, { ok: true }>;

export const ISSUE_VM_PROVIDER_HOLD_MS = 30 * 60_000;
export const ISSUE_VM_REFUSED_STATUSES = [401, 402, 403];

export class PluginVmRefusal extends Error {
  constructor(readonly status: number) {
    super(`The plugin refused VM creation with HTTP ${status}.`);
  }
}

type IssueVmProviderHold = { provider: string; status: number; message: string };

export function issueVmHoldReason({ provider, status, message }: IssueVmProviderHold): string {
  return status === ISSUE_VM_NETWORK_HOLD_STATUS
    ? `VMs at ${provider} can't reach this Paws. ${message.replace(/\.$/, "")}`
    : `${provider} refused to create issue VMs`;
}

export function* issueVmAdmissionSteps(q: Q, input: IssueVmSpendRequest) {
  const holds = yield* activeIssueVmProviderHoldsSteps(q, input.workspaceId, input.at);
  const hold = holds.find(({ provider }) => provider === input.provider);
  if (hold)
    return {
      ok: false,
      reason: "provider_hold",
      message: issueVmHoldReason(hold),
    } satisfies IssueVmAdmission as IssueVmAdmission;
  const limit = yield* issueVmLimitSteps(q, input);
  if (limit) return limit;
  return (yield* issueVmSpendCheckSteps(q, input)) as IssueVmAdmission;
}

export function* issueVmLimitSteps(
  q: Q,
  { memberUserId, ...input }: { workspaceId: string; memberUserId: string | null; at: number },
) {
  const sections = yield* readSettingSectionsSteps(q, ["issue_vm"]);
  const settings = issueVmSettings(configFromSections(sections).issueVm);
  if (memberUserId !== null) {
    const member = { ...input, memberUserId };
    const memberLimit = (yield* activeIssueVmGrantLimitSteps(q, member)) ?? settings.perMember;
    const memberInUse = yield* issueVmsInUseSteps(q, member);
    if (memberInUse >= memberLimit)
      return {
        ok: false,
        reason: "member_limit",
        limit: memberLimit,
        inUse: memberInUse,
      } as const;
  }
  const workspaceInUse = yield* issueVmsInUseSteps(q, { workspaceId: input.workspaceId });
  if (workspaceInUse >= settings.workspaceMax)
    return {
      ok: false,
      reason: "workspace_limit",
      limit: settings.workspaceMax,
      inUse: workspaceInUse,
    } as const;
  return null;
}

export function* issueVmAllowanceSteps(
  q: Q,
  input: { workspaceId: string; memberUserId: string; at: number },
) {
  const sections = yield* readSettingSectionsSteps(q, ["issue_vm"]);
  const granted = yield* activeIssueVmGrantLimitSteps(q, input);
  const { workspaceMax, perMember } = issueVmSettings(configFromSections(sections).issueVm);
  return Math.min(workspaceMax, granted ?? perMember);
}

export function* issueVmWakeAdmissionSteps(q: Q, input: IssueVmSpendRequest) {
  return (yield* issueVmSpendCheckSteps(q, input)) as IssueVmAdmission;
}
