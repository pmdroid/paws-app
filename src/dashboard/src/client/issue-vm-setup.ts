import type {
  ItemState,
  StatusIssueVm,
  StatusIssueVmAttempt,
  StatusItem,
  StatusRun,
} from "../contract";
import { durationLabel, esc, utcClock } from "./format";
import { detailGlyph } from "./issue-detail";
import type { IssueStatus } from "./issue-status";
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

/* The VM view: what the issue page shows instead of agent work while the VM is set up. */

/** The eight setup steps of an issue VM, in order, as the VM view lists them. */
const ISSUE_VM_PHASES = [
  ["capacity", "Wait for capacity"],
  ["request", "Request VM"],
  ["create", "Create VM"],
  ["packages", "Install packages"],
  ["runner_install", "Install runner"],
  ["runner_connect", "Connect runner"],
  ["scheduler", "Wait for scheduler"],
  ["agent", "Start agent"],
] as const;

export type IssueVmPhaseId = (typeof ISSUE_VM_PHASES)[number][0];

/** Where one setup step stands. `skipped`: no packages to install; `reused`: a reused VM. */
export type IssueVmPhaseStatus =
  | "done"
  | "in_progress"
  | "waiting"
  | "pending"
  | "failed"
  | "skipped"
  | "reused";

const PHASE_STATUS: Record<IssueVmPhaseStatus, string> = {
  done: "Done",
  in_progress: "In progress",
  waiting: "Waiting",
  pending: "Pending",
  failed: "Failed",
  skipped: "Skipped",
  reused: "Reused",
};

/** Steps that wait on something else rather than doing work: the mock marks them Waiting. */
const WAITING_PHASES: readonly number[] = [0, 5, 6];

export interface IssueVmPhaseRow {
  id: IssueVmPhaseId;
  name: string;
  status: IssueVmPhaseStatus;
  /** How long the step took, or has taken so far; null when Paws holds no time for it. */
  ms: number | null;
}

export interface IssueVmPageView {
  /** The step in progress (or the one that failed), 0 to 7. */
  index: number;
  failed: boolean;
  status: IssueStatus;
  /** When the item was queued, for the status row. */
  queuedAt: string | null;
  heading: string;
  message: string;
  replacement: string | null;
  log: { label: string; lines: string[] } | null;
  rows: IssueVmPhaseRow[];
  facts: [string, string][];
  agent: string;
}

type PageInput = SetupInput & Pick<StatusItem, "timeline" | "stateTimes">;

/** The current phase of a live VM, by the setup step it belongs to. */
const PHASE_INDEX: Partial<Record<NonNullable<StatusIssueVm["phase"]>, number>> = {
  waiting: 0,
  requested: 1,
  creating: 2,
  securing: 2,
  booting: 2,
  packages: 3,
  installing: 4,
  connecting: 5,
  waking: 5,
  online: 6,
  ready: 7,
};

const STATUS_TITLES = [
  "Waiting for an issue VM",
  "Issue VM requested",
  "Creating issue VM",
  "Issue VM created",
  "Installing the Paws runner",
  "Waiting for the runner to connect",
  "Issue VM online",
  "Issue VM ready",
];

const FAILED_NOUNS = [
  "Issue VM",
  "VM request",
  "VM creation",
  "Package install",
  "Runner install",
  "Runner connection",
  "Issue VM",
  "Agent start",
];

const CAPACITY = /\b(its owner|the workspace) already has (\d+) of (\d+)/;

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** Whole seconds, as the setup rows show them: `42s`, `1m 05s`. */
export function setupDuration(value: number): string {
  const seconds = Math.max(0, Math.round(value / 1000));
  return seconds >= 60
    ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
    : `${seconds}s`;
}

function clock(iso: string): string {
  return new Date(iso).toISOString().slice(11, 19);
}

/** Recorded starts of the eight steps; the step in progress starts when its phase began. */
function phaseStarts(
  attempt: StatusIssueVmAttempt | undefined,
  waitStart: string | null,
): (string | null)[] {
  if (!attempt) return [waitStart, null, null, null, null, null, null, null];
  if (attempt.reusedAt !== null)
    return [waitStart, null, null, null, null, attempt.reusedAt, null, null];
  return [
    waitStart,
    attempt.requestedAt,
    attempt.createdAt,
    attempt.packagesAt,
    attempt.runnerInstallAt,
    attempt.runnerOnlineAt,
    null,
    null,
  ];
}

/**
 * The issue page's VM view: the step Paws is on, what it is doing and how long each of the
 * eight setup steps took, for the latest VM (or the one Paws is waiting to request).
 * Null when the item has no VM being set up.
 */
export function issueVmPageView(input: PageInput): IssueVmPageView | null {
  const setup = issueVmSetupView(input);
  if (!setup?.settingUp) return null;
  const { attempts, issueVm, generatedAt } = input;
  const waiting = issueVm?.phase === "waiting";
  const latest = waiting ? undefined : attempts.at(-1);
  const failed = latest?.state === "failed";
  const reused = (latest?.reusedAt ?? null) !== null;
  const starts = phaseStarts(latest, null);
  const recorded = starts.findLastIndex((start) => start !== null);
  const index = waiting
    ? 0
    : failed
      ? Math.max(1, recorded)
      : ((issueVm?.phase ? PHASE_INDEX[issueVm.phase] : undefined) ?? Math.max(1, recorded));
  const queued = input.timeline?.findLast((event) => event.to === "queued")?.at ?? null;
  const previous = attempts.at(waiting ? -1 : -2);
  const firstQueued = latest
    ? (input.timeline?.findLast(
        (event) => event.to === "queued" && Date.parse(event.at) <= Date.parse(latest.requestedAt),
      )?.at ?? null)
    : null;
  starts[0] = waiting
    ? (issueVm?.since ?? null)
    : previous && previous !== latest
      ? (previous.endedAt ?? firstQueued)
      : firstQueued;
  if (!failed && issueVm?.since && index > 0) starts[index] = issueVm.since;
  const end = failed ? latest!.endedAt : generatedAt;
  const rows: IssueVmPhaseRow[] = ISSUE_VM_PHASES.map(([id, name], i) => {
    const status: IssueVmPhaseStatus =
      i < index
        ? reused && i >= 1 && i <= 4
          ? "reused"
          : i === 3 && starts[3] === null
            ? "skipped"
            : "done"
        : i > index
          ? "pending"
          : failed
            ? "failed"
            : WAITING_PHASES.includes(i)
              ? "waiting"
              : "in_progress";
    const from = i <= index ? starts[i] : null;
    const to =
      i === index ? end : (starts.slice(i + 1, index + 1).find((start) => start !== null) ?? null);
    return {
      id,
      name,
      status,
      ms: status === "skipped" || status === "reused" ? null : ms(from ?? null, to),
    };
  });
  const provider = latest ? issueVmProviderLabel(latest.provider) : "";
  const capacity = waiting ? CAPACITY.exec(issueVm?.detail ?? "") : null;
  const waitLine = (issueVm?.detail ?? "").replace(/^Waiting for an issue VM:\s*/, "").trim();
  const failure = latest?.failure ?? null;
  const timedOut = failed && /\btimed out\b|\bwithin \d/i.test(failure ?? "");
  const headings = [
    "Waiting for capacity",
    `Request sent to ${provider}`,
    "Allocating the server",
    "Installing repository packages",
    "Setting up the runner",
    reused ? "Waking the issue VM" : "Connecting to Paws",
    "Waiting for the scheduler",
    "Starting the agent",
  ];
  const capacityLine = capacity
    ? capacity[1] === "the workspace"
      ? `All ${capacity[3]} workspace VMs are in use.`
      : `This issue's owner already has ${capacity[2]} of ${capacity[3]} issue VMs.`
    : "";
  const messages = [
    capacity
      ? `${capacityLine} Paws will request a VM for this issue when a slot opens.`
      : waitLine
        ? sentence(waitLine)
        : "Paws will request a VM for this issue when one is available.",
    `Paws sent the request to ${provider} and is waiting for confirmation.`,
    `${provider} is allocating the server. Once it starts, Paws will install the repository packages and connect the runner.`,
    "The server is running. Paws is installing the repository packages before setting up the runner.",
    latest?.packagesAt
      ? "The repository packages are installed. Paws is setting up the runner on this VM."
      : "The server is running. Paws is setting up the runner on this VM.",
    reused
      ? "Paws is waking a VM from an earlier issue. The agent starts once its runner connects."
      : "The runner is installed. Paws is waiting for its first connection before starting the agent.",
    `The runner is connected. The scheduler will start the agent automatically.${
      issueVm?.phase === "online" && issueVm.detail ? ` ${sentence(issueVm.detail)}` : ""
    }`,
    "Setup is complete. Paws is starting the agent on this VM. The first turn will appear in the transcript.",
  ];
  const replaces = setup.replacement !== null && failed;
  const message = failed
    ? [
        failure ? sentence(failure) : "Paws recorded no failure detail.",
        replaces ? "Paws will replace the VM automatically." : "",
        "The agent has not started.",
      ]
        .filter(Boolean)
        .join(" ")
    : messages[index]!;
  const log =
    failed && latest
      ? {
          label: index === 5 ? "Connection log" : "Setup log",
          lines: [
            [latest.requestedAt, "VM requested"],
            [latest.reusedAt, "Reused a VM from an earlier issue"],
            [latest.createdAt, "VM created"],
            [latest.packagesAt, "Package install started"],
            [latest.runnerInstallAt, "Runner install started"],
            [latest.runnerOnlineAt, "Runner enrolled, waiting for its first connection"],
            [latest.endedAt, failure ?? "VM failed"],
          ]
            .filter((line): line is [string, string] => line[0] !== null)
            .map(([at, text]) => `${clock(at)} UTC  ${text}`),
        }
      : null;
  const glyph: ItemState = failed
    ? "needs_human"
    : index === 7
      ? "merged"
      : WAITING_PHASES.includes(index)
        ? "queued"
        : "running";
  const runner = failed
    ? index === 5
      ? timedOut
        ? "Timed out"
        : "Failed"
      : "Not connected"
    : index >= 6
      ? "Connected"
      : index === 5
        ? "Connecting"
        : "Not connected";
  const facts: [string, string][] = [
    ["Provider", provider || "Not chosen yet"],
    capacity
      ? [
          capacity[1] === "the workspace" ? "Workspace capacity" : "Owner capacity",
          `${capacity[2]} of ${capacity[3]} in use`,
        ]
      : ["Attempt", String(latest?.attempt ?? (previous?.attempt ?? 0) + 1)],
    ...(latest?.name && index >= 3 ? [["VM name", latest.name] as [string, string]] : []),
    ["Runner", runner],
  ];
  return {
    index,
    failed,
    status: {
      kind: failed ? "failed" : glyph === "queued" ? "waiting" : "working",
      glyph,
      label: failed ? "Issue VM setup failed" : STATUS_TITLES[index]!,
    },
    queuedAt: queued ?? input.stateTimes?.since ?? null,
    heading: failed
      ? `${FAILED_NOUNS[index]} ${timedOut ? "timed out" : "failed"}`
      : headings[index]!,
    message,
    replacement: failed ? null : setup.replacement,
    log,
    rows,
    facts,
    agent:
      index === 7
        ? "Starting on the connected runner."
        : "No turns yet. Agent spend begins with the first turn.",
  };
}

const ROW_GLYPH: Record<IssueVmPhaseStatus, ItemState> = {
  done: "merged",
  in_progress: "running",
  waiting: "queued",
  pending: "queued",
  failed: "needs_human",
  skipped: "queued",
  reused: "merged",
};

function phaseRow(row: IssueVmPhaseRow): string {
  return `<li class="issue-vm-setup-row" data-vm-phase="${row.id}" data-vm-phase-state="${row.status}">${detailGlyph(ROW_GLYPH[row.status])}<span>${esc(row.name)}</span><small>${PHASE_STATUS[row.status]}</small><span class="issue-vm-setup-time">${row.ms === null || row.status === "pending" ? "" : esc(setupDuration(row.ms))}</span></li>`;
}

export interface IssueVmPageSlots {
  status: IssueStatus;
  current: string;
  stages: string;
  next: string;
  controls: string;
  main: string;
  rail: string;
}

/**
 * The issue layout's slots for the VM view: status, the Issue VM stage strip, the current
 * step and, in Detailed, the eight setup steps and the VM's facts in the rail.
 */
export function issueVmPageSlots(view: IssueVmPageView, detailed: boolean): IssueVmPageSlots {
  const later = ["Implementation", "Verification", "Merge"];
  const stages = `<ol class="issue-stages issue-vm-stages" aria-label="Issue stages"><li data-stage="vm" data-stage-state="current" aria-current="step"><span class="issue-stage-name">${detailGlyph(view.status.glyph)}Issue VM</span></li>${later
    .map(
      (name) =>
        `<li data-stage="${name.toLowerCase()}" data-stage-state="upcoming"><span class="issue-stage-name">${detailGlyph("queued")}${name}</span></li>`,
    )
    .join("")}</ol>`;
  const log = view.log
    ? `<div class="issue-vm-diagnostic"><details open><summary>${esc(view.log.label)}</summary><pre>${esc(view.log.lines.join("\n"))}</pre></details></div>`
    : "";
  const progress = detailed
    ? `<h2 class="issue-vm-progress-heading" id="issue-vm-progress">Setup progress<small>${view.index} of ${ISSUE_VM_PHASES.length} complete</small></h2><ol class="issue-vm-setup-rows" role="list" aria-labelledby="issue-vm-progress">${view.rows.map(phaseRow).join("")}</ol>`
    : "";
  const main = `<section class="issue-vm-page" aria-labelledby="issue-vm-heading" data-issue-vm-page="${ISSUE_VM_PHASES[view.index]![0]}"${view.failed ? " data-vm-failed" : ""}>
    <h2 id="issue-vm-heading">${esc(view.heading)}</h2>
    <p class="issue-vm-message">${esc(view.message)}</p>
    ${view.replacement ? `<p class="issue-vm-message" data-vm-replacement>${esc(view.replacement)}</p>` : ""}
    ${log}${progress}
  </section>`;
  const rail = `<aside class="issue-rail issue-vm-rail" aria-label="Issue VM" data-issue-slot="rail"><h2>Issue VM</h2><dl class="issue-vm-facts">${view.facts
    .map(
      ([term, value]) =>
        `<dt>${esc(term)}</dt><dd>${term === "VM name" ? `<code>${esc(value)}</code>` : esc(value)}</dd>`,
    )
    .join("")}</dl><h2>Agent</h2><p class="issue-vm-agent">${esc(view.agent)}</p></aside>`;
  return {
    status: view.status,
    current: view.queuedAt ? `Queued at ${utcClock(view.queuedAt)} UTC` : "",
    stages,
    next: "",
    controls: "",
    main,
    rail,
  };
}
