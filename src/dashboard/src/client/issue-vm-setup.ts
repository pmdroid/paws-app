import type {
  ItemState,
  StatusIssueVm,
  StatusIssueVmAttempt,
  StatusItem,
  StatusRun,
} from "../contract";
import { durationLabel, esc, utcClock } from "./format";
import { detailGlyph } from "./issue-detail";
import { issueVmPhaseLabel, issueVmProviderLabel } from "./issue-vms";

/** Where one recorded setup step stands: done, happening now, failed, or not reached yet. */
export type IssueVmStepState = "done" | "current" | "failed" | "upcoming";

export type IssueVmStepId =
  | "waiting"
  | "requested"
  | "created"
  | "packages"
  | "runner_install"
  | "runner_online"
  | "reused"
  | "waking"
  | "agent";

export interface IssueVmStep {
  id: IssueVmStepId;
  label: string;
  state: IssueVmStepState;
  /** When the step was recorded; null when Paws holds no time for it. */
  at: string | null;
  /** Time from this step to the next recorded one, or to now while it is current. */
  ms: number | null;
  detail: string | null;
}

export interface IssueVmAttemptView {
  attempt: number;
  provider: string;
  runner: string | null;
  host: string | null;
  label: string;
  tone: ItemState;
  failure: string | null;
  steps: IssueVmStep[];
}

export interface IssueVmSetupView {
  /** True while the VM is not yet running the agent: setup comes before implementation. */
  settingUp: boolean;
  /** Something failed on a VM of this item; failed attempts stay listed. */
  failed: boolean;
  replacement: string | null;
  attempts: IssueVmAttemptView[];
}

type SetupInput = Pick<StatusItem, "state"> & {
  issueVm?: StatusIssueVm | undefined;
  attempts: readonly StatusIssueVmAttempt[];
  run: Pick<StatusRun, "startedAt"> | undefined;
  generatedAt: string;
};

const ENDED_ITEM_STATES: readonly ItemState[] = ["completed", "merged", "stopped", "needs_human"];
const AGENT_STATES: readonly ItemState[] = [
  "running",
  "verifying",
  "awaiting_input",
  "merge_queue",
  "completed",
  "merged",
];

/** Phases of the current VM, by the setup step that is in progress during it. */
const ACTIVE_STEP: Partial<Record<NonNullable<StatusIssueVm["phase"]>, IssueVmStepId>> = {
  waiting: "waiting",
  requested: "created",
  creating: "created",
  securing: "created",
  booting: "created",
  packages: "packages",
  installing: "runner_install",
  connecting: "runner_online",
  online: "agent",
  ready: "agent",
  waking: "waking",
};

const DONE: Record<IssueVmStepId, string> = {
  waiting: "Waited for capacity",
  requested: "VM requested",
  created: "VM created",
  packages: "Package install started",
  runner_install: "Runner install started",
  runner_online: "Runner online",
  reused: "Reused a VM from an earlier issue",
  waking: "VM woke",
  agent: "Agent started",
};

const UPCOMING: Partial<Record<IssueVmStepId, string>> = {
  created: "VM created",
  runner_online: "Runner online",
  agent: "Agent started",
};

function ms(from: string | null, to: string | null): number | null {
  if (from === null || to === null) return null;
  const delta = Date.parse(to) - Date.parse(from);
  return Number.isNaN(delta) ? null : Math.max(0, delta);
}

/** The run's start counts for this VM only when the runner was online before it began. */
function agentStartedOn(
  attempt: StatusIssueVmAttempt,
  run: Pick<StatusRun, "startedAt"> | undefined,
): string | null {
  if (!run || attempt.runnerOnlineAt === null) return null;
  const started = Date.parse(run.startedAt);
  if (started < Date.parse(attempt.runnerOnlineAt)) return null;
  if (attempt.endedAt !== null && started > Date.parse(attempt.endedAt)) return null;
  return run.startedAt;
}

function activeLabel(id: IssueVmStepId, vm: StatusIssueVm): string {
  switch (id) {
    case "waiting":
      return vm.detail?.replace(/^Waiting for an issue VM:\s*/, "") || "Waiting for VM capacity";
    case "created":
      return vm.phase === "requested"
        ? "Waiting for the provider to create the VM"
        : vm.phase === "creating"
          ? "Creating the VM"
          : issueVmPhaseLabel(vm.phase ?? "creating");
    case "packages":
      return "Installing packages";
    case "runner_install":
      return "Installing the runner";
    case "runner_online":
      return "Waiting for the runner to connect";
    case "agent":
      return vm.phase === "online"
        ? vm.detail || "Runner online; waiting for the scheduler to start the agent"
        : "Starting the agent";
    case "waking":
      return "Waking the VM";
    default:
      return DONE[id];
  }
}

const OPTIONAL: readonly IssueVmStepId[] = ["packages", "runner_install", "waking"];

function attemptSteps(
  attempt: StatusIssueVmAttempt,
  current: StatusIssueVm | undefined,
  item: Pick<StatusItem, "state">,
  run: Pick<StatusRun, "startedAt"> | undefined,
  generatedAt: string,
): IssueVmStep[] {
  const reused = attempt.reusedAt !== null;
  const agentAt = agentStartedOn(attempt, run);
  const recorded: [IssueVmStepId, string | null][] = reused
    ? [
        ["reused", attempt.reusedAt],
        ["waking", null],
        ["runner_online", null],
        ["agent", agentAt],
      ]
    : [
        ["requested", attempt.requestedAt],
        ["created", attempt.createdAt],
        ["packages", attempt.packagesAt],
        ["runner_install", attempt.runnerInstallAt],
        ["runner_online", attempt.runnerOnlineAt],
        ["agent", agentAt],
        ["waking", null],
      ];
  const live = current !== undefined && attempt.endedAt === null;
  const phase = live ? current.phase : undefined;
  const agentDone =
    agentAt !== null ||
    (phase === "ready" && AGENT_STATES.includes(item.state)) ||
    phase === "asleep" ||
    phase === "sleeping" ||
    (phase === "waking" && !reused);
  let active = phase ? ACTIVE_STEP[phase] : undefined;
  if (active === "agent" && agentDone) active = undefined;
  const activeIndex = active ? recorded.findIndex(([id]) => id === active) : -1;
  const agentIndex = recorded.findIndex(([id]) => id === "agent");
  const reachedIndex = Math.max(
    activeIndex - 1,
    recorded.findLastIndex(([, at]) => at !== null),
    agentDone ? agentIndex : -1,
  );
  const failed = attempt.state === "failed";
  const steps: IssueVmStep[] = [];
  recorded.forEach(([id, at], index) => {
    const step = (state: IssueVmStepState, label: string, time: string | null): IssueVmStep => ({
      id,
      label,
      state,
      at: time,
      ms: null,
      detail: null,
    });
    if (index === activeIndex && current) {
      steps.push({
        ...step("current", activeLabel(id, current), current.since ?? null),
        ms: ms(current.since ?? null, generatedAt),
      });
    } else if (index <= reachedIndex) {
      if (at !== null || !OPTIONAL.includes(id)) steps.push(step("done", DONE[id], at));
    } else if (failed) {
      if (index === reachedIndex + 1)
        steps.push({
          ...step("failed", `${UPCOMING[id] ?? DONE[id]}: failed`, attempt.endedAt),
          detail: attempt.failure,
        });
    } else if (UPCOMING[id]) {
      steps.push(step("upcoming", UPCOMING[id], null));
    }
  });
  return steps.map((step, index) => {
    if (step.state !== "done" || step.at === null || step.id === "agent") return step;
    const next = steps
      .slice(index + 1)
      .find((later) => later.at !== null && later.state !== "upcoming");
    return { ...step, ms: ms(step.at, next?.at ?? attempt.endedAt) };
  });
}

function attemptTone(
  attempt: StatusIssueVmAttempt,
  current: StatusIssueVm | undefined,
): [ItemState, string] {
  if (attempt.state === "failed") return ["needs_human", "Failed"];
  if (attempt.state === "deleted") return ["stopped", "Removed"];
  if (current?.phase && attempt.endedAt === null) {
    const label = issueVmPhaseLabel(current.phase);
    const tone: ItemState =
      current.phase === "ready"
        ? "running"
        : current.phase === "online" || current.phase === "waiting"
          ? "queued"
          : current.phase === "asleep"
            ? "stopped"
            : "running";
    return [tone, label];
  }
  return attempt.state === "asleep" ? ["stopped", "Asleep"] : ["running", "Running"];
}

/**
 * What the issue page shows of the item's issue VMs: each VM in order, with the setup steps
 * Paws recorded, how long each took, and what failed. Null for an item that never had one.
 */
export function issueVmSetupView(input: SetupInput): IssueVmSetupView | null {
  const { attempts, issueVm, run, generatedAt } = input;
  const waiting = issueVm?.phase === "waiting";
  if (!attempts.length && !waiting) return null;
  const latest = attempts.at(-1);
  const liveLatest = latest !== undefined && latest.endedAt === null && !waiting;
  const views: IssueVmAttemptView[] = attempts.map((attempt) => {
    const current = attempt === latest && liveLatest ? issueVm : undefined;
    const [tone, label] = attemptTone(attempt, current);
    return {
      attempt: attempt.attempt,
      provider: issueVmProviderLabel(attempt.provider),
      runner: attempt.runner,
      host: attempt.host,
      label,
      tone,
      failure: attempt.failure,
      steps: attemptSteps(attempt, current, input, run, generatedAt),
    };
  });
  if (waiting && issueVm) {
    const step: IssueVmStep = {
      id: "waiting",
      label: activeLabel("waiting", issueVm),
      state: "current",
      at: issueVm.since ?? null,
      ms: ms(issueVm.since ?? null, generatedAt),
      detail: null,
    };
    views.push({
      attempt: (latest?.attempt ?? 0) + 1,
      provider: "",
      runner: null,
      host: null,
      label: "Waiting",
      tone: "queued",
      failure: null,
      steps: [
        step,
        ...(["created", "runner_online", "agent"] as const).map((id): IssueVmStep => ({
          id,
          label: UPCOMING[id]!,
          state: "upcoming",
          at: null,
          ms: null,
          detail: null,
        })),
      ],
    });
  }
  const failedCount = attempts.filter((attempt) => attempt.state === "failed").length;
  const ended = ENDED_ITEM_STATES.includes(input.state);
  const shownLatest = views.at(-1)!;
  const latestFailed = latest?.state === "failed" && !waiting;
  const replacement =
    failedCount === 0
      ? null
      : latestFailed
        ? ended
          ? null
          : "Paws replaces the failed VM automatically."
        : waiting
          ? `Paws is replacing the failed VM: attempt ${shownLatest.attempt} is waiting for capacity.`
          : `Paws replaced the failed VM automatically with attempt ${shownLatest.attempt}.`;
  const agentOnLatest = shownLatest.steps.some(
    (step) => step.id === "agent" && step.state === "done",
  );
  return {
    settingUp:
      !ended &&
      !agentOnLatest &&
      !(liveLatest && (issueVm?.phase === "asleep" || issueVm?.phase === "sleeping")),
    failed: failedCount > 0,
    replacement,
    attempts: views,
  };
}

function stepRow(step: IssueVmStep): string {
  const glyph: ItemState =
    step.state === "done"
      ? "merged"
      : step.state === "failed"
        ? "needs_human"
        : step.state === "current"
          ? "running"
          : "queued";
  const time = step.at
    ? `<time datetime="${esc(step.at)}" title="${esc(step.at)}">${esc(utcClock(step.at))} UTC</time>`
    : "";
  const took =
    step.ms === null
      ? step.state === "upcoming"
        ? '<span class="issue-vm-step-time">Not yet</span>'
        : ""
      : `<span class="issue-vm-step-time">${step.state === "current" ? "for " : ""}${esc(durationLabel(step.ms))}</span>`;
  return `<li class="issue-vm-step" data-vm-step="${step.id}" data-vm-step-state="${step.state}">${detailGlyph(glyph)}<span class="issue-vm-step-label">${esc(step.label)}</span><span class="issue-vm-step-at">${time}</span>${took}${step.detail ? `<p class="issue-vm-step-detail">${esc(step.detail)}</p>` : ""}</li>`;
}

function attemptBlock(view: IssueVmAttemptView, count: number): string {
  const facts = [
    view.provider,
    view.host ? `host ${view.host}` : "",
    view.runner ? `runner ${view.runner}` : "",
  ].filter(Boolean);
  const heading = count > 1 ? `VM attempt ${view.attempt}` : "Issue VM";
  return `<div class="issue-vm-attempt" data-vm-attempt="${view.attempt}" data-vm-attempt-state="${view.tone}">
    <h3 class="issue-vm-attempt-heading">${detailGlyph(view.tone)}<span>${esc(heading)}</span><span class="issue-vm-attempt-meta">${esc([view.label, ...facts].join(", "))}</span></h3>
    <ol class="issue-vm-steps" role="list">${view.steps.map(stepRow).join("")}</ol>
  </div>`;
}

/**
 * The issue VM section of the issue page, above implementation. Simple view shows it while
 * the VM is being set up or a VM failed; Detailed view shows it whenever the item had a VM.
 */
export function issueVmSetupSection(view: IssueVmSetupView | null, detailed: boolean): string {
  if (view === null) return "";
  if (!detailed && !view.settingUp && !view.failed) return "";
  const lede = view.settingUp
    ? "Paws is setting up this issue's VM. The agent starts once its runner is online."
    : "";
  return `<section class="issue-line-section issue-vm-setup" aria-labelledby="issue-vm-heading" data-issue-vm-setup="${view.settingUp ? "active" : "done"}">
    <h2 id="issue-vm-heading">Issue VM setup</h2>
    ${lede ? `<p class="issue-vm-lede">${esc(lede)}</p>` : ""}
    ${view.replacement ? `<p class="issue-vm-replacement" data-vm-replacement>${esc(view.replacement)}</p>` : ""}
    ${view.attempts.map((attempt) => attemptBlock(attempt, view.attempts.length)).join("")}
  </section>`;
}
