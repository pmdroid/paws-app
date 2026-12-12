import { isTransientGitError, normalizeFailure, TRANSIENT_RETRY_BASE_MS } from "../core";
import {
  deleteIssueVmSetupHoldSteps,
  getIssueVmSetupHoldSteps,
  saveIssueVmSetupHoldSteps,
  type IssueVmProvider,
  type IssueVmSetupHold,
  type IssueVmSpec,
  type Q,
  type Steps,
} from "../db";
import { journal } from "../journal";
import { DEFAULT_ISSUE_VM } from "./resources";

export const MAX_ISSUE_VM_SETUP_ATTEMPTS = 3;
const SETUP_RETRY_CAP_MS = 10 * 60_000;

export type IssueVmSetupStage = "install" | "packages" | "prepare" | "provider";

const STAGES: [IssueVmSetupStage, RegExp][] = [
  ["install", /runner install(?: on \S+)? failed|^The boot step\b.*\bfailed/i],
  ["packages", /packages failed|package install failed/i],
  ["prepare", /^Preparing\b.*\bfor the runner\b.*\bfailed/i],
];

const STAGE_TEXT: Record<IssueVmSetupStage, string> = {
  install: "the runner install",
  packages: "the package install",
  prepare: "preparing the VM",
  provider: "creating the VM",
};

export function issueVmSetupFailure(failure: string): {
  stage: IssueVmSetupStage;
  deterministic: boolean;
} {
  const stage = STAGES.find(([, pattern]) => pattern.test(failure))?.[0] ?? "provider";
  return { stage, deterministic: stage !== "provider" && !isTransientGitError(failure) };
}

export function issueVmSetupStage(failure: string): string {
  return `issue VM ${issueVmSetupFailure(failure).stage}`;
}

function shown(failure: string): string {
  const line = (failure.trim().split("\n")[0] ?? "").replace(/[.\s]+$/, "");
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

function sameSpec(a: IssueVmSpec | null, b: IssueVmSpec | null): boolean {
  const left = a ?? DEFAULT_ISSUE_VM;
  const right = b ?? DEFAULT_ISSUE_VM;
  const packages = (spec: IssueVmSpec) => [...spec.packages].sort().join("\n");
  return (
    left.vcpus === right.vcpus &&
    left.memoryGb === right.memoryGb &&
    left.diskGb === right.diskGb &&
    packages(left) === packages(right)
  );
}

export function issueVmSetupHoldLine(
  hold: Pick<IssueVmSetupHold, "stage" | "failure" | "attempts">,
) {
  const stage = STAGE_TEXT[hold.stage as IssueVmSetupStage] ?? STAGE_TEXT.provider;
  const tries = hold.attempts === 1 ? "1 issue VM" : `${hold.attempts} issue VMs`;
  return `Paused: ${stage} failed on ${tries} (${shown(hold.failure)}). Paws creates no other VM for this issue until the repository's VM settings change or someone chooses Retry.`;
}

export function* recordIssueVmSetupFailureSteps(
  q: Q,
  input: {
    itemId: string;
    provider: IssueVmProvider;
    spec: IssueVmSpec | null;
    failure: string;
    at: number;
  },
): Steps<IssueVmSetupHold> {
  const previous = yield* getIssueVmSetupHoldSteps(q, input.itemId);
  const { stage, deterministic } = issueVmSetupFailure(input.failure);
  const spec =
    input.spec === null
      ? null
      : {
          vcpus: input.spec.vcpus,
          memoryGb: input.spec.memoryGb,
          diskGb: input.spec.diskGb,
          packages: input.spec.packages,
        };
  const counted =
    previous !== null && previous.provider === input.provider && sameSpec(previous.spec, spec)
      ? previous.attempts
      : 0;
  const attempts = counted + 1;
  const held = deterministic || attempts >= MAX_ISSUE_VM_SETUP_ATTEMPTS;
  const hold: IssueVmSetupHold = {
    itemId: input.itemId,
    provider: input.provider,
    spec,
    stage,
    signature: normalizeFailure(input.failure),
    failure: input.failure,
    attempts,
    failedAt: input.at,
    heldAt: held ? input.at : null,
  };
  yield* saveIssueVmSetupHoldSteps(q, hold);
  if (held)
    journal(
      `issue_vm_setup_held item=${input.itemId} stage=${stage} attempts=${attempts} deterministic=${deterministic}`,
    );
  return hold;
}

export function* issueVmSetupWaitSteps(
  q: Q,
  input: { itemId: string; provider: IssueVmProvider; spec: IssueVmSpec; now: number },
  write: boolean,
): Steps<{ wait: string; held: boolean } | null> {
  const hold = yield* getIssueVmSetupHoldSteps(q, input.itemId);
  if (hold === null) return null;
  if (hold.provider !== input.provider || !sameSpec(hold.spec, input.spec)) {
    if (write && (yield* deleteIssueVmSetupHoldSteps(q, input.itemId)))
      journal(`issue_vm_setup_hold_lifted item=${input.itemId} reason=configuration`);
    return null;
  }
  if (hold.heldAt !== null) return { wait: issueVmSetupHoldLine(hold), held: true };
  const retryAt =
    hold.failedAt +
    Math.min(TRANSIENT_RETRY_BASE_MS * 2 ** (hold.attempts - 1), SETUP_RETRY_CAP_MS);
  return input.now < retryAt
    ? { wait: "Waiting to retry its issue VM after a provider error", held: false }
    : null;
}

export function* retryIssueVmSetupSteps(q: Q, itemId: string): Steps<boolean> {
  const hold = yield* getIssueVmSetupHoldSteps(q, itemId);
  if (hold === null || hold.heldAt === null) return false;
  yield* saveIssueVmSetupHoldSteps(q, {
    ...hold,
    attempts: MAX_ISSUE_VM_SETUP_ATTEMPTS - 1,
    failedAt: 0,
    heldAt: null,
  });
  journal(`issue_vm_setup_hold_lifted item=${itemId} reason=retry`);
  return true;
}

export function* clearIssueVmSetupHoldSteps(q: Q, itemId: string): Steps<void> {
  if (yield* deleteIssueVmSetupHoldSteps(q, itemId))
    journal(`issue_vm_setup_hold_lifted item=${itemId} reason=created`);
}
