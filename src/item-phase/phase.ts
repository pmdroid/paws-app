import { createHash } from "node:crypto";
import { issueVmWaitKind, OWNER_CAP_WAIT, WAIT_REASONS, type WorkItemState } from "../core";
import {
  itemPhaseSourcesSteps,
  runnerVerdictsMissingLine,
  workspaceKeyWaitLine,
  type IssueVmProviderProgress,
  type ItemHoldReason,
  type ItemPhaseHold,
  type ItemPhaseItem,
  type ItemPhaseSources,
  type Q,
  type RunnerVerdictsMissing,
  type Steps,
} from "../db";
import { PLAIN } from "./status";

export const PHASE_KINDS = ["working", "waiting", "attention", "inactive", "unknown"] as const;
export type PhaseKind = (typeof PHASE_KINDS)[number];

export type CurrentPhase = {
  code: string;
  text: string;
  kind: PhaseKind;
  since: string | null;
  lastSignalAt: string | null;
};

export type ItemPhase = { currentPhase: CurrentPhase; occurrence: string };

export type PhaseAudience =
  | {
      kind: "dashboard";
      workspaceId: string | null;
      runnerNames: "all" | ReadonlySet<string>;
      issues: "all" | ReadonlySet<string>;
      accessDetail: boolean;
    }
  | { kind: "linear"; workspaceId: string };

type Selected = {
  code: string;
  text: string;
  kind: PhaseKind;
  since: number | null;
  lastSignalAt?: number | null;
  subject?: unknown;
};

const INACTIVE: Partial<Record<WorkItemState, string>> = {
  planning: "Planning",
  proposed: "Not started",
  paused: "Paused",
  manual: "Handed over for manual work",
  completed: "Completed",
  merged: "Merged",
  cancelled: "Cancelled",
};

const WORKING: Partial<Record<WorkItemState, string>> = {
  running: "Running",
  recovering: "Recovering an interrupted turn",
  verifying: "Verifying the work",
  merge_queue: "Waiting for merge turn",
};

const HOLD_TEXT: Record<Exclude<ItemHoldReason, "blocked" | "overlap" | "slot">, string> = {
  project: "Waiting for its project to release it",
  workspace: "Waiting for its workspace to be ready",
  paused: "New starts in its repository are paused",
  cap: OWNER_CAP_WAIT,
};

function seesRunner(audience: PhaseAudience, name: string | null): name is string {
  if (audience.kind !== "dashboard" || name === null) return false;
  return audience.runnerNames === "all" || audience.runnerNames.has(name);
}

function seesIssue(audience: PhaseAudience, identifier: string): boolean {
  return (
    audience.kind === "dashboard" && (audience.issues === "all" || audience.issues.has(identifier))
  );
}

function fullDetail(audience: PhaseAudience): boolean {
  return audience.kind === "dashboard" && audience.accessDetail && audience.runnerNames === "all";
}

function issueList(audience: PhaseAudience, identifiers: readonly string[]): string {
  const named = identifiers.filter((id) => seesIssue(audience, id));
  const hidden = Math.max(identifiers.length - named.length, named.length ? 0 : 1);
  const parts = [
    ...named,
    ...(hidden === 0 ? [] : [hidden === 1 ? "another issue" : `${hidden} other issues`]),
  ];
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

function holdPhase(audience: PhaseAudience, hold: ItemPhaseHold): Selected | null {
  const waiting = (code: string, text: string): Selected => ({
    code,
    text,
    kind: "waiting",
    since: hold.since,
    subject: hold.blockers,
  });
  if (hold.queueLine !== undefined)
    return waiting(
      hold.reason,
      fullDetail(audience) ? hold.queueLine : WAIT_REASONS[hold.reason].line,
    );
  if (hold.reason === "blocked")
    return waiting("blocked", `Blocked by ${issueList(audience, hold.blockers)}`);
  if (hold.reason === "overlap")
    return waiting(
      "overlap",
      `Waiting for ${issueList(audience, hold.blockers.slice(0, 1))} to merge first, then rebasing`,
    );
  if (hold.reason !== "slot") return waiting(hold.reason, HOLD_TEXT[hold.reason]);
  return hold.blockers.length === 0 || hold.slot?.code === "free_runner"
    ? waiting("slot", "Waiting for a free runner")
    : null;
}

/* Why: The steps of an issue VM that is being set up for a queued item. Its hold still says it waits
 * for a runner, because no runner can take it until the VM's runner is online, but the item is
 * already assigned to that VM: show what the VM is doing instead.
 */
export type ItemVmPhase = Readonly<{
  phase: string;
  since: number;
  /* Invariant: The provider's words, or those of the core for a stage without any. */
  line: string;
  /* Security: What may leave Paws in place of `line`, when that also holds an error. */
  outside?: string;
  /* Invariant: Only while `line` says what went wrong. */
  failure?: VmFailure;
}>;
/* Security: Who the provider says has to act. Paws picks the person and the button. */
export type VmFailure = Pick<IssueVmProviderProgress, "who" | "act">;

const VM_SETUP: ReadonlySet<string> = new Set([
  ...["requested", "creating", "securing", "booting", "packages", "installing", "connecting"],
  ...["waking", "ready", "online"],
]);

/* Invariant: A wait from the scheduler that only says the VM isn't ready yet. Any other one,
 * such as a refusal by the VM's runner, keeps showing once the VM is ready.
 */
function vmStartWait(hold: ItemPhaseHold | undefined): boolean {
  return (
    hold?.blockers[0] === undefined ||
    hold.slot?.code === "free_runner" ||
    issueVmWaitKind(hold.slot) === "starting"
  );
}

function vmSetupPhase(hold: ItemPhaseHold | undefined, vm: ItemVmPhase | null): Selected | null {
  if (!vm || (hold && hold.reason !== "slot")) return null;
  const { phase, line, since } = vm;
  const setup = VM_SETUP.has(phase);
  if (vm.failure)
    return (setup || phase === "failed") && vmStartWait(hold)
      ? {
          code: "issue_vm_failed",
          text: `${line}${/[.!?…]$/.test(line) ? "" : "."} Paws tries again.`,
          kind: "waiting",
          since,
        }
      : null;
  if (!setup) return null;
  if ((phase === "ready" || phase === "online") && !vmStartWait(hold)) return null;
  return { code: `issue_vm_${phase}`, text: line, kind: "working", since };
}

const START_TEXT: Record<string, string> = {
  placement: "Placing on a runner",
  start_commit: "Preparing starting commit",
  prompt: "Preparing prompt",
};

const RESTORE_REASON: Record<string, string> = {
  no_snapshot: "no saved session",
  other_account: "different account",
  not_installed: "missing agent",
  download: "transfer failed",
  integrity: "checksum mismatch",
  unpack: "extraction failed",
  load: "session could not load",
};

function observedPhase(
  audience: PhaseAudience,
  item: ItemPhaseItem,
  sources: ItemPhaseSources,
  prefixes: readonly string[],
): Selected | null {
  const row = sources.observations.find(
    (found) =>
      found.itemId === item.id &&
      found.itemVersion === item.version &&
      found.runId === item.currentRunId &&
      prefixes.some((prefix) => found.source.startsWith(prefix)),
  );
  if (!row || !sources.live.has(item.id)) return null;
  const name = row.context.runnerName;
  const runner = seesRunner(audience, typeof name === "string" ? name : null) ? name : "the runner";
  const reason = RESTORE_REASON[String(row.context.reason)];
  const text =
    START_TEXT[row.code] ??
    {
      issue: `Sending work to ${runner}`,
      session_new: `Starting a new session on ${runner} from the last pushed commit${reason ? ` · ${reason}` : ""}`,
      session_restore: `Starting from the last checkpoint on ${runner}`,
      agent_working: `Agent working on ${runner}`,
    }[row.code];
  if (!text) return null;
  return {
    code: row.code,
    text,
    kind: "working",
    since: row.startedAt,
    lastSignalAt: row.lastSignalAt,
    subject: row.operationId,
  };
}

function turnPhase(
  audience: PhaseAudience,
  item: ItemPhaseItem,
  sources: ItemPhaseSources,
  now: number,
): Selected | null {
  if (!sources.live.has(item.id)) return null;
  const pause = item.currentRunId ? sources.pauses.get(item.currentRunId) : undefined;
  if (pause && pause.resumeAt > now)
    return {
      code: "usage_pause",
      text: `Waiting for agent quota until ${new Date(pause.resumeAt).toISOString().slice(11, 16)} UTC`,
      kind: "waiting",
      since: pause.pausedAt,
    };
  const work = sources.work.get(item.id);
  if (work && !work.live) return null;
  const runner = work && seesRunner(audience, work.runnerName) ? work.runnerName : "the runner";
  if (work?.waitSince != null)
    return {
      code: "tool_wait",
      text: `Waiting for a tool on ${runner}`,
      kind: "waiting",
      since: work.waitSince,
    };
  const observed = observedPhase(audience, item, sources, ["start:", "restore:"]);
  if (observed) return observed;
  if (work && work.acknowledgedAt === null)
    return {
      code: "runner_accept",
      text: `Waiting for ${runner} to accept the work`,
      kind: "waiting",
      since: null,
    };
  const turn = observedPhase(audience, item, sources, ["turn:"]);
  if (work && !turn)
    return {
      code: "runner_preparing",
      text: `Preparing on ${runner}`,
      kind: "working",
      since: work.acknowledgedAt,
    };
  return turn;
}

function queuedPhase(
  audience: PhaseAudience,
  item: ItemPhaseItem,
  sources: ItemPhaseSources,
  vm: ItemVmPhase | null,
): Selected {
  const started = observedPhase(audience, item, sources, ["start:"]);
  if (started) return started;
  const setup = sources.setupHolds.get(item.id);
  if (setup) {
    if (setup.reason === "sign-in-expired" && setup.workspacePays)
      return {
        code: "setup_workspace-key",
        text: workspaceKeyWaitLine(setup.key),
        kind: "waiting",
        since: setup.since,
      };
    const runner = seesRunner(audience, setup.runnerName) ? setup.runnerName : "your runner";
    const text =
      setup.reason === "no-runner"
        ? "Waiting for an admin to set up issue VMs"
        : setup.reason === "no-agent-account"
          ? setup.workspacePays
            ? `Waiting for the workspace's ${setup.key} key`
            : "Add an agent account"
          : setup.reason === "sign-in-expired"
            ? !setup.wants.key
              ? "Sign in again"
              : setup.wants.plan
                ? `Renew your ${setup.key} login`
                : `Save a new ${setup.key} key`
            : `Sign in on ${runner}`;
    return { code: `setup_${setup.reason}`, text, kind: "attention", since: setup.since };
  }
  const hold = sources.holds.get(item.id);
  const settingUp = vmSetupPhase(hold, vm);
  if (settingUp) return settingUp;
  const held = hold && holdPhase(audience, hold);
  const position = sources.positions.get(item.id);
  if (held && !(held.code === "slot" && position && position > 1 && fullDetail(audience)))
    return held;
  const observed = sources.observations.find(
    (row) =>
      row.itemId === item.id && row.source === "placement" && row.itemVersion === item.version,
  );
  if (observed) {
    const { vmDetail, ...rest } = observed.context as RunnerVerdictsMissing;
    const detail = audience.kind === "dashboard" && audience.accessDetail ? { vmDetail } : {};
    const text = runnerVerdictsMissingLine({ ...rest, ...detail });
    if (text)
      return {
        code: observed.code.startsWith("vm_") ? "runner_wait" : observed.code,
        text,
        kind: "waiting",
        since: observed.startedAt,
        lastSignalAt: observed.lastSignalAt,
        subject: rest,
      };
  }
  if (position !== undefined && (!hold || held?.code === "slot"))
    return {
      code: "runner_queue",
      text: `Waiting for a runner (${position - 1} item${position === 2 ? "" : "s"} ahead)`,
      kind: "waiting",
      since: hold?.since ?? null,
    };
  if (hold?.reason === "slot")
    return {
      code: "runner_wait",
      text: fullDetail(audience)
        ? (hold.blockers[0] ?? "No free slot on any runner")
        : "Waiting for a runner",
      kind: "waiting",
      since: hold.since,
    };
  return {
    code: "queued",
    text: "Queued",
    kind: "waiting",
    since: item.stateSince ?? item.createdAt,
  };
}

function statePhase(
  audience: PhaseAudience,
  item: ItemPhaseItem,
  sources: ItemPhaseSources,
  now: number,
  vm: ItemVmPhase | null,
): Selected {
  const wait = sources.closeoutWaits.get(item.id);
  if (wait && (item.state === "verifying" || item.state === "merge_queue"))
    return {
      code: wait.reason,
      text: (fullDetail(audience) ? wait.line : WAIT_REASONS[wait.reason].line) || PLAIN.waiting,
      kind: "waiting",
      since: wait.since,
    };
  const turn =
    item.state === "running" || item.state === "recovering"
      ? turnPhase(audience, item, sources, now)
      : item.state === "verifying"
        ? observedPhase(audience, item, sources, ["start:"])
        : null;
  if (turn) return turn;
  if (sources.work.get(item.id)?.live === false && turnStates.has(item.state))
    return {
      code: "no_activity",
      text: "No current activity reported",
      kind: "unknown",
      since: null,
      lastSignalAt: item.stateSince ?? item.createdAt,
    };
  const entered =
    item.state === "planning" || item.state === "proposed"
      ? item.createdAt
      : (item.stateSince ?? item.createdAt);
  const inactive = INACTIVE[item.state];
  if (inactive)
    return { code: item.state, text: inactive, kind: "inactive", since: entered } as const;
  const working = WORKING[item.state];
  if (working)
    return sources.live.has(item.id)
      ? ({ code: item.state, text: working, kind: "working", since: entered } as const)
      : ({
          code: "no_activity",
          text: "No current activity reported",
          kind: "unknown",
          since: null,
          lastSignalAt: entered,
        } as const);
  if (item.state === "failed")
    return { code: "failed", text: "Work stopped", kind: "attention", since: entered } as const;
  if (item.state === "awaiting_input")
    return {
      code: "awaiting_input",
      text: "Waiting for your answer",
      kind: "attention",
      since: entered,
    } as const;
  return queuedPhase(audience, item, sources, vm);
}

const turnStates = new Set<WorkItemState>(["running", "recovering"]);
const QUEUED = new Set<WorkItemState>(["queued"]);

function iso(at: number | null | undefined): string | null {
  return at == null ? null : new Date(at).toISOString();
}

export function* currentPhasesForItemsSteps(
  q: Q,
  items: readonly string[] | readonly { id: string }[] | ItemPhaseSources,
  now: number,
  audience: PhaseAudience,
  issueVm?: (q: Q, itemId: string, now: number) => Steps<ItemVmPhase | null>,
): Steps<Map<string, ItemPhase>> {
  const sources =
    "items" in items
      ? items
      : yield* itemPhaseSourcesSteps(
          q,
          items.map((item) => (typeof item === "string" ? item : item.id)),
          now,
        );
  const phases = new Map<string, ItemPhase>();
  for (const item of sources.items) {
    if (item.workspaceId !== audience.workspaceId) continue;
    const vm =
      issueVm && QUEUED.has(item.state) && !sources.setupHolds.has(item.id)
        ? yield* issueVm(q, item.id, now)
        : null;
    const phase: Selected = statePhase(audience, item, sources, now, vm);
    const lastSignalAt = phase.lastSignalAt === undefined ? phase.since : phase.lastSignalAt;
    const occurrence = createHash("sha256")
      .update(JSON.stringify([item.id, phase.code, phase.subject ?? null, phase.since]))
      .digest("hex")
      .slice(0, 32);
    phases.set(item.id, {
      currentPhase: {
        code: phase.code,
        text: phase.text,
        kind: phase.kind,
        since: iso(phase.since),
        lastSignalAt: iso(lastSignalAt),
      },
      occurrence,
    });
  }
  return phases;
}
