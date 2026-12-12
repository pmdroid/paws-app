import {
  currentItemSlotWaitSteps,
  itemStartWaitSteps,
  issueVmWasReusedSteps,
  latestItemIssueVmSteps,
  runnerStandingSteps,
  type IssueVmProvider,
  type IssueVmPhaseRow,
  type Q,
  type Steps,
} from "../db";
import { RUNNER_ONLINE_MS } from "../runner-placement";
import { redactAgentText } from "../runner-protocol";

const ISSUE_VM_PHASES = [
  "waiting",
  "requested",
  "creating",
  "packages",
  "installing",
  "connecting",
  "online",
  "ready",
  "waking",
  "sleeping",
  "asleep",
  "failed",
  "removing",
] as const;

export type IssueVmPhase = {
  phase: (typeof ISSUE_VM_PHASES)[number];
  provider: IssueVmProvider | null;
  since: number;
  detail: string | null;
};

export function* itemIssueVmStatusSteps(
  q: Q,
  itemId: string,
  now: number,
  placementWait?: string | null,
) {
  const vm = yield* latestItemIssueVmSteps(q, itemId);
  const wait =
    placementWait === undefined && (!vm || vm.deletedAt !== null)
      ? yield* currentItemSlotWaitSteps(q, itemId)
      : placementWait
        ? { line: placementWait, since: now }
        : null;
  const phase = yield* issueVmPhaseSteps(
    q,
    vm,
    now,
    wait && (placementWait !== undefined || isIssueVmWait(wait.line)) ? wait : undefined,
  );
  if (phase?.phase !== "ready") return { vm: phase?.phase === "waiting" ? null : vm, phase };
  const start = yield* itemStartWaitSteps(q, itemId);
  if (!start) return { vm, phase };
  return {
    vm,
    phase: {
      ...phase,
      phase: "online" as const,
      since: Math.max(phase.since, start.since ?? 0),
      detail:
        start.line && !/^Waiting for its (old )?issue VM\b/.test(start.line)
          ? redactAgentText(start.line)
          : null,
    },
  };
}

function isIssueVmWait(line: string) {
  return /^(Waiting for (an issue VM:|a VM host|a free slot on a VM host)|Reading the repository VM requirements$|VM request .* is larger than any available issue VM)/.test(
    line,
  );
}

export function* issueVmPhaseSteps(
  q: Q,
  vm: IssueVmPhaseRow | null,
  now: number,
  wait?: { line: string; since: number },
): Steps<IssueVmPhase | null> {
  if ((!vm || vm.state === "deleted" || (vm.state === "failed" && vm.deletedAt !== null)) && wait)
    return {
      phase: "waiting",
      provider: null,
      since: wait.since,
      detail: redactAgentText(wait.line),
    };
  if (!vm || vm.state === "deleted") return null;
  const reused = (yield* issueVmWasReusedSteps(q, vm)) ? "Reused issue VM" : null;
  const phase = (
    name: IssueVmPhase["phase"],
    since = vm.stateAt,
    detail: string | null = reused,
  ): IssueVmPhase => ({ phase: name, provider: vm.provider, since, detail });
  if (vm.state === "deleting") return phase("removing");
  if (vm.state === "failed")
    return phase(
      "failed",
      vm.stateAt,
      vm.failure ? redactAgentText(vm.failure).trim() || null : null,
    );
  if (vm.operation === "wake" || (vm.state === "asleep" && vm.want === "awake" && reused))
    return phase("waking");
  if (vm.operation === "sleep") return phase("sleeping");
  if (vm.state === "asleep") return phase("asleep");
  if (vm.runnerId !== null) {
    const runner = yield* runnerStandingSteps(q, vm.runnerId);
    if (
      vm.state === "awake" &&
      runner?.status === "active" &&
      runner.revokedAt === null &&
      runner.lastSeenAt !== null &&
      runner.lastSeenAt > now - RUNNER_ONLINE_MS
    )
      return phase("ready");
    return phase("connecting", Math.max(vm.stateAt, vm.tokenMintedAt ?? 0));
  }
  if (vm.tokenMintedAt !== null) return phase("installing", vm.tokenMintedAt);
  if (vm.state === "awake") return phase("connecting");
  if (vm.packagesAt !== null) return phase("packages", vm.packagesAt);
  return vm.state === "creating" && vm.providerVmId === null
    ? phase("requested", vm.createdAt)
    : phase("creating");
}
