import { configFromSections, issueVmSettings } from "../config";
import {
  activeIssueVmGrantLimitSteps,
  activeIssueVmProviderHoldsSteps,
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

export function* heldIssueVmProvidersSteps(q: Q, workspaceId: string, at: number) {
  return (yield* activeIssueVmProviderHoldsSteps(q, workspaceId, at)).map(
    ({ provider }) => provider,
  );
}

export function* issueVmAdmissionSteps(
  q: Q,
  input: IssueVmSpendRequest & { memberUserId: string },
) {
  if ((yield* heldIssueVmProvidersSteps(q, input.workspaceId, input.at)).includes(input.provider))
    return {
      ok: false,
      reason: "provider_hold",
      message: `${input.provider} refused to create issue VMs`,
    } satisfies IssueVmAdmission as IssueVmAdmission;
  const sections = yield* readSettingSectionsSteps(q, ["issue_vm"]);
  const settings = issueVmSettings(configFromSections(sections).issueVm);
  const granted = yield* activeIssueVmGrantLimitSteps(q, input);
  const memberLimit = granted ?? settings.perMember;
  const memberInUse = yield* issueVmsInUseSteps(q, input);
  if (memberInUse >= memberLimit)
    return {
      ok: false,
      reason: "member_limit",
      limit: memberLimit,
      inUse: memberInUse,
    } satisfies IssueVmAdmission as IssueVmAdmission;
  const workspaceInUse = yield* issueVmsInUseSteps(q, { workspaceId: input.workspaceId });
  if (workspaceInUse >= settings.workspaceMax)
    return {
      ok: false,
      reason: "workspace_limit",
      limit: settings.workspaceMax,
      inUse: workspaceInUse,
    } satisfies IssueVmAdmission as IssueVmAdmission;
  return (yield* issueVmSpendCheckSteps(q, input)) as IssueVmAdmission;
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
