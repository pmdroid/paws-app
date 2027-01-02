import { activeMergeRepair } from "./journey";
import { itemLabel } from "./format";
import { routeHref } from "./route";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import {
  Archive,
  ArrowDown,
  Bot,
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CirclePause,
  CircleStop,
  Clock3,
  GitMerge,
  GitPullRequest,
  Hourglass,
  ListChecks,
  MonitorPlay,
  NotebookPen,
  Unlink,
  type LucideIcon,
} from "lucide-react";
import type {
  IssueDetailResponse,
  StatusActivity,
  StatusIssueVm,
  StatusRun,
  StatusVerdict,
} from "../contract";
import { pastAgentName } from "./agents";

type Stage = "queue" | "setup" | "agent" | "checks" | "merge" | "finish";
type Tone = "active" | "waiting" | "attention" | "failed" | "paused" | "stopped" | "done";
type Progress = {
  at: Stage;
  tone: Tone;
  icon: LucideIcon;
  title: string;
  detail?: ReactNode;
  metric?: string;
};

const labels: Record<Stage, string> = {
  queue: "Queue",
  setup: "Setup",
  agent: "Agent",
  checks: "Checks",
  merge: "Merge",
  finish: "Finish",
};
const setupLabels: Partial<Record<NonNullable<StatusIssueVm["phase"]>, string>> = {
  requested: "Requesting a VM",
  creating: "Creating the VM",
  securing: "Securing the VM",
  booting: "Starting the VM",
  packages: "Installing packages",
  installing: "Installing the agent tools",
  connecting: "Connecting to the VM",
  online: "Starting the agent",
  ready: "Starting the agent",
  waking: "Waking the VM",
};

function progressFor(
  snapshot: IssueDetailResponse,
  run?: StatusRun,
  verdict?: StatusVerdict,
): Progress {
  const { issue: item, issueVm: vm, mergeQueue } = snapshot;
  const { state, doing, queue } = item;
  const agent = item.agent ? pastAgentName(item.agent) : "The agent";
  const preparing =
    vm?.state === "creating" ||
    (!!vm?.phase && !!setupLabels[vm.phase]) ||
    doing?.phase === "preparing";
  const position = queue?.position
    ? queue.position === 1
      ? "First in line"
      : "No. " + queue.position + " in line"
    : undefined;
  const failedChecks = verdict && ["exhausted", "rejected", "blocked"].includes(verdict.decision);
  const priorStage: Stage =
    state === "verifying" || verdict
      ? "checks"
      : run
        ? "agent"
        : preparing || vm?.state === "asleep" || item.currentPhase?.code === "repository"
          ? "setup"
          : "queue";

  if (state === "stopped")
    return {
      at: priorStage,
      tone: "stopped",
      title: item.archivedAt
        ? "Archived"
        : run
          ? "Agent stopped"
          : "Stopped before the agent started",
      icon: item.archivedAt ? Archive : CircleStop,
    };
  if (state === "merged" || state === "completed") {
    const merged = state === "merged";
    return {
      at: merged ? "merge" : "finish",
      tone: "done",
      icon: item.archivedAt ? Archive : merged ? GitMerge : CircleCheck,
      title: item.archivedAt ? "Archived" : merged ? "Changes merged" : "Work completed",
      detail: item.archivedAt
        ? merged
          ? "The changes were merged."
          : "The work is complete."
        : undefined,
    };
  }
  if (doing?.kind === "paused" || run?.state === "paused" || run?.usagePause)
    return {
      at: priorStage,
      tone: "paused",
      icon: CirclePause,
      title: run
        ? "Agent paused"
        : priorStage === "setup"
          ? "VM setup paused"
          : "Paused in the queue",
      detail: item.noControls ? "Work is on hold." : "Resume when you’re ready to continue.",
    };
  if (vm?.state === "failed")
    return {
      at: "setup",
      tone: "failed",
      title: "VM setup failed",
      icon: CircleAlert,
      detail: "The agent couldn’t start. Check the setup details.",
    };
  if (state === "needs_human" && !failedChecks)
    return {
      at: priorStage,
      tone: "attention",
      icon: CircleAlert,
      title: run ? "Action needed" : "Setup needs attention",
      detail: item.currentPhase?.text || doing?.question || "Resolve the issue before continuing.",
    };
  if (state === "awaiting_input" || snapshot.questions.length)
    return {
      at: priorStage,
      tone: "attention",
      icon: CircleHelp,
      title: item.noControls ? "Waiting for an answer" : "Waiting for your input",
      detail: item.noControls ? "The issue owner can answer the question below." : undefined,
    };
  if (failedChecks)
    return {
      at: "checks",
      tone: "failed",
      icon: CircleAlert,
      title: "Checks failed",
      detail: verdict.summary || "Review the failed checks below.",
    };
  if (item.blockers.length)
    return {
      at: "queue",
      tone: "attention",
      icon: Unlink,
      title: "Blocked",
      detail: (
        <>
          Waiting for{" "}
          {item.blockers.map((id, i) => (
            <span key={id}>
              {i ? ", " : ""}
              <a href={routeHref({ view: "issues", id })}>{id}</a>
            </span>
          ))}{" "}
          to finish.
        </>
      ),
    };
  if (
    doing?.kind === "slot" ||
    item.held?.reason === "slot" ||
    queue?.waitingFor?.kind === "slots" ||
    vm?.phase === "waiting"
  ) {
    const busy = queue && queue.totalSlots > 0 && queue.busySlots === queue.totalSlots;
    const reason = !busy
      ? ""
      : queue.totalSlots === 1
        ? "The only slot is busy. "
        : queue.totalSlots === 2
          ? "Both slots are busy. "
          : "All " + queue.totalSlots + " slots are busy. ";
    return {
      at: "queue",
      tone: "waiting",
      icon: Hourglass,
      title: "Waiting for a slot",
      metric: position,
      detail: reason + "Work starts automatically when a slot opens.",
    };
  }
  if (preparing && !run)
    return {
      at: "setup",
      tone: "active",
      icon: MonitorPlay,
      title: (vm?.phase && setupLabels[vm.phase]) || "Preparing the workspace",
      detail:
        vm?.phase === "online" || vm?.phase === "ready"
          ? "The workspace is ready."
          : "A slot is reserved. " + agent + " will start when the workspace is ready.",
    };
  if (state === "queued")
    return {
      at: "queue",
      tone: "waiting",
      icon: Clock3,
      title: "Queued",
      metric: position,
      detail: queue?.waitingFor?.text || "Paws will assign a slot automatically.",
    };
  if (state === "planning")
    return {
      at: "agent",
      tone: "active",
      icon: NotebookPen,
      title: agent + " is planning the work",
    };
  if (state === "merge_queue") {
    const entry = mergeQueue.find((e) => e.itemId === item.id);
    if (entry?.waitingFor === "review")
      return {
        at: "merge",
        tone: "attention",
        icon: GitPullRequest,
        title: "Waiting for review",
        detail: "A reviewer needs to approve the changes.",
      };
    return {
      at: "merge",
      tone: "active",
      icon: GitMerge,
      title: "In the merge queue",
      detail: entry?.detail,
    };
  }
  if (state === "verifying") {
    const checks = verdict?.checks || [];
    const passed = checks.filter((c) => c.state === "passed").length;
    return {
      at: "checks",
      tone: "active",
      icon: ListChecks,
      title: "Running checks",
      metric: checks.length ? passed + " of " + checks.length + " passed" : undefined,
    };
  }
  const repair = activeMergeRepair(item);
  if (repair)
    return {
      at: "agent",
      tone: "active",
      icon: repair === "ci" ? ListChecks : GitMerge,
      title: agent + (repair === "ci" ? " is fixing CI" : " is resolving merge conflicts"),
    };
  return { at: "agent", tone: "active", icon: Bot, title: agent + " is working" };
}

export type ViewStatus = {
  tone: "ok" | "warn" | "bad" | "mute" | "accent";
  label: string;
  detail?: string;
  href?: string;
};
export function progressHeader(
  snapshot: IssueDetailResponse,
  run?: StatusRun,
  verdict?: StatusVerdict,
): ViewStatus {
  const { issue: item } = snapshot;
  const phase = progressFor(snapshot, run, verdict);
  const label = itemLabel(item.state);
  if (item.archivedAt) return { tone: "mute", label: "Archived" };
  if (phase.tone === "paused") return { tone: "mute", label: "Paused" };
  if (phase.tone === "stopped") return { tone: "mute", label };
  if (phase.tone === "failed") return { tone: "bad", label: phase.title };
  if (phase.tone === "done") return { tone: "ok", label };
  if (phase.tone === "attention") {
    if (phase.at === "queue" && item.blockers.length)
      return { tone: "warn", label: "Blocked", detail: item.blockers.join(", ") };
    return { tone: "warn", label: phase.at === "merge" ? phase.title : label };
  }
  if (phase.at === "setup") return { tone: "accent", label: "Starting VM" };
  if (phase.at === "queue" && phase.icon === Hourglass) return { tone: "mute", label: phase.title };
  return { tone: "accent", label };
}

type ProgressOptions = {
  jump?: { target: string; label: string } | undefined;
  stagesKey: string;
  stagesOpen: boolean;
};

function Tracker({
  current,
  merge,
  options,
}: {
  current: Progress;
  merge: boolean;
  options?: ProgressOptions | undefined;
}) {
  const jump = options?.jump;
  const steps: Stage[] = ["queue", "setup", "agent", "checks", merge ? "merge" : "finish"];
  const index = steps.indexOf(current.at);
  const Icon = current.icon;
  return (
    <section
      className="work-progress"
      aria-label="Issue progress"
      data-phase={current.at}
      data-tone={current.tone}
    >
      <div className="work-progress-summary">
        <span className="work-progress-icon">
          <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
        </span>
        <div className="work-progress-copy" role="status" aria-atomic="true">
          <h2>
            {current.title}
            {options && (
              <button
                type="button"
                className="issue-link-button work-stages-toggle"
                id="issue-stages-toggle"
                aria-label="Issue stages"
                aria-controls="issue-stages"
                aria-expanded={options.stagesOpen}
                data-action="section-toggle"
                data-item={options.stagesKey}
                data-attempt="1"
                data-open={options.stagesOpen}
              >
                <ChevronDown size={16} aria-hidden="true" />
              </button>
            )}
          </h2>
          {current.detail && <p>{current.detail}</p>}
        </div>
        {current.metric && <span className="work-progress-metric">{current.metric}</span>}
        {jump && (
          <button
            type="button"
            className="issue-link-button work-progress-jump"
            data-issue-jump={jump.target}
          >
            {jump.label}
            <ArrowDown size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      <ol id="issue-stages" aria-label="Issue stages">
        {steps.map((id, i) => {
          const reached = i < index || (i === index && current.tone === "done");
          const here = i === index && !reached;
          const state = reached
            ? "complete"
            : here
              ? "current"
              : current.tone === "stopped"
                ? "not reached"
                : "pending";
          return (
            <li key={id} data-step={id} data-state={state} aria-current={here ? "step" : undefined}>
              <span className="work-progress-node" aria-hidden="true">
                {reached ? <Check size={11} strokeWidth={3} /> : here ? <i /> : null}
              </span>
              <span>
                {labels[id]}
                <span className="sr-only">, {state}</span>
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function issueProgress(
  snapshot: IssueDetailResponse,
  run: StatusRun | undefined,
  verdict: StatusVerdict | undefined,
  local: boolean,
  options?: ProgressOptions,
) {
  const current = progressFor(snapshot, run, verdict);
  const merge =
    current.at === "merge" || (current.at !== "finish" && (!local || !!snapshot.issue.pr));
  return renderToStaticMarkup(<Tracker current={current} merge={merge} options={options} />);
}

export function hasConversation(
  snapshot: IssueDetailResponse,
  run?: StatusRun,
  transcript: readonly StatusActivity[] = [],
) {
  return !!(
    run?.activity?.some((a) => a.kind !== "system") ||
    transcript.length ||
    snapshot.questions.length ||
    snapshot.session?.activities.length ||
    snapshot.session?.questions.length
  );
}
