import {
  currentItemSlotWaitSteps,
  itemStartWaitSteps,
  issueVmWasReusedSteps,
  latestItemIssueVmSteps,
  runnerStandingSteps,
  type IssueVmProvider,
  type IssueVm,
  type IssueVmPhaseRow,
  type Q,
  type Steps,
} from "../db";
import { RUNNER_ONLINE_MS } from "../runner-placement";
import { redactAgentText } from "../runner-protocol";
import { issueVmAgentSteps } from "./agent-ready";
import { activeProviderProgress, providerProgressFailure } from "./provider-progress";

const ISSUE_VM_PHASES = [
  "waiting",
  "requested",
  "creating",
  "securing",
  "booting",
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

const PROVIDER_PHASES = {
  allocating: "creating",
  securing_network: "securing",
  booting: "booting",
  installing_packages: "packages",
  installing_runner: "installing",
  waiting_for_runner: "connecting",
  sleeping: "sleeping",
  waking: "waking",
  removing: "removing",
} as const satisfies Record<string, IssueVmPhase["phase"]>;

export function issueVmProviderPhase(
  vm: Pick<IssueVm, "providerProgress" | "generation" | "operation" | "state" | "provider">,
): IssueVmPhase | null {
  const progress = activeProviderProgress(vm);
  if (!progress || vm.state === "failed" || vm.state === "deleted" || vm.state === "unknown")
    return null;
  const stage = progress.stage;
  if (stage === "failed") {
    const detail = providerProgressFailure(progress.code);
    if (detail === null) return null;
    const phase =
      progress.operation === "create"
        ? "creating"
        : progress.operation === "sleep"
          ? "sleeping"
          : progress.operation === "wake"
            ? "waking"
            : "removing";
    const previous = progress.previousStage;
    return {
      phase:
        previous && Object.hasOwn(PROVIDER_PHASES, previous)
          ? PROVIDER_PHASES[previous as keyof typeof PROVIDER_PHASES]
          : phase,
      provider: vm.provider,
      since: progress.at,
      detail,
    };
  }
  if (!Object.hasOwn(PROVIDER_PHASES, stage)) return null;
  return {
    phase: PROVIDER_PHASES[stage as keyof typeof PROVIDER_PHASES],
    provider: vm.provider,
    since: progress.at,
    detail: null,
  };
}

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
  const observed = issueVmProviderPhase(vm);
  if (vm.state === "deleting") return observed ?? phase("removing");
  if (vm.state === "failed")
    return phase(
      "failed",
      vm.stateAt,
      vm.failure ? redactAgentText(vm.failure).trim() || null : null,
    );
  if (vm.operation === "wake" || (vm.state === "asleep" && vm.want === "awake" && reused))
    return observed ?? phase("waking");
  if (vm.operation === "sleep") return observed ?? phase("sleeping");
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
    const agent = vm.state === "creating" ? yield* issueVmAgentSteps(q, vm) : null;
    if (agent && !agent.ready)
      return phase(
        "connecting",
        vm.tokenMintedAt ?? vm.stateAt,
        agent.line[0]!.toUpperCase() + agent.line.slice(1),
      );
    return phase("connecting", Math.max(vm.stateAt, vm.tokenMintedAt ?? 0));
  }
  if (observed && vm.state === "creating") return observed;
  if (vm.tokenMintedAt !== null) return phase("installing", vm.tokenMintedAt);
  if (vm.state === "awake") return phase("connecting");
  if (vm.packagesAt !== null) return phase("packages", vm.packagesAt);
  return vm.state === "creating" && vm.providerVmId === null
    ? phase("requested", vm.createdAt)
    : phase("creating");
}
