import { createHash } from "node:crypto";
import {
  itemPhaseFactsForItemsSteps,
  runnerVerdictsMissingLine,
  type ItemPhaseFacts,
  type Q,
  type RunnerVerdictsMissing,
  type RunnerVerdictsMissingCode,
  type Steps,
} from "../db";

export type PhaseKind = "working" | "waiting" | "attention" | "inactive" | "unknown";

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
      workspaceId: string;
      runnerNames: "all" | ReadonlySet<string>;
      issues: "all" | ReadonlySet<string>;
      accessDetail: boolean;
    }
  | { kind: "linear"; workspaceId: string };

type Draft = {
  code: string;
  text: string;
  kind: PhaseKind;
  since: number | null;
  lastSignalAt?: number | null;
  subject?: string;
};

const QUESTION_KINDS: Record<string, string> = {
  agent: "agent question",
  clarification: "clarification",
  repository: "repository choice",
  "runner-wait": "runner setup",
  "runner-repository": "runner repository",
  "closeout-help": "verification help",
  "ci-help": "CI help",
  "time-limit": "time limit",
  "visual-review": "visual review",
  "github-auth": "GitHub access",
  "plan-approval": "plan approval",
  split: "split approval",
  link: "issue link",
  "push-outage": "GitHub outage",
  "policy-outage": "policy outage",
};

const HOLD_TEXT: Record<string, string> = {
  project: "Waiting for project authorization",
  workspace: "Waiting for workspace setup",
  reconciling: "Waiting for issue reconciliation",
  snapshot: "Waiting for the issue snapshot",
  paused: "New starts are paused",
  cap: "Waiting for an owner slot",
};

const MISSING_CODES: RunnerVerdictsMissing[] = [
  { missing: "settings_unavailable" },
  { missing: "admission_pending", read: "repository" },
  { missing: "admission_pending", read: "labels" },
  { missing: "profile_missing" },
  { missing: "vm_intake" },
  { missing: "vm_disabled_no_runner" },
  { missing: "session_missing" },
  { missing: "issue_missing" },
  { missing: "workspace_missing" },
  { missing: "team_missing" },
  { missing: "owner_missing" },
  { missing: "access_pending", access: "repository" },
  { missing: "access_pending", access: "workspace" },
  { missing: "access_pending", access: "repository", denied: true },
  { missing: "access_pending", access: "workspace", denied: true },
  { missing: "authority_changed" },
  { missing: "unreported" },
];

const MISSING_BY_TEXT = new Map<string, RunnerVerdictsMissing>(
  MISSING_CODES.map((missing) => [runnerVerdictsMissingLine(missing)!, missing]),
);

const INACTIVE: Record<string, [string, string]> = {
  planning: ["planning", "Planning"],
  paused: ["paused", "Paused"],
  manual: ["manual", "Taken over manually"],
  completed: ["completed", "Completed"],
  merged: ["merged", "Merged"],
  cancelled: ["cancelled", "Cancelled"],
};

const START_STEPS: Record<string, string> = {
  placement: "Placing on a runner",
  start_commit: "Preparing starting commit",
  prompt: "Preparing prompt",
};

function iso(at: number | null | undefined): string | null {
  return at === null || at === undefined ? null : new Date(at).toISOString();
}

function visibleRunnerName(audience: PhaseAudience, known: ReadonlyMap<string, string>) {
  return (runnerId: string | null | undefined): string | null => {
    if (!runnerId || audience.kind !== "dashboard") return null;
    if (audience.runnerNames !== "all" && !audience.runnerNames.has(runnerId)) return null;
    return known.get(runnerId) ?? null;
  };
}

function on(name: string | null) {
  return name ? ` on ${name}` : "";
}

function visibleIssues(audience: PhaseAudience, identifiers: readonly string[]) {
  if (audience.kind !== "dashboard") return { shown: [], hidden: identifiers.length };
  const shown = identifiers.filter(
    (identifier) => audience.issues === "all" || audience.issues.has(identifier),
  );
  return { shown, hidden: identifiers.length - shown.length };
}

function issueList({ shown, hidden }: { shown: string[]; hidden: number }) {
  const parts = [...shown];
  if (hidden) parts.push(hidden === 1 ? "another issue" : `${hidden} other issues`);
  if (parts.length <= 1) return parts[0] ?? "another issue";
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

function missingDraft(
  missing: RunnerVerdictsMissing,
  audience: PhaseAudience,
  since: number | null,
): Draft | null {
  const restricted = audience.kind === "linear" || !audience.accessDetail;
  const text = runnerVerdictsMissingLine(missing, restricted ? "restricted" : "full");
  if (text === null) return null;
  const code: RunnerVerdictsMissingCode = missing.missing;
  return {
    code,
    text,
    kind: ["access_pending", "admission_pending", "authority_changed", "vm_intake"].includes(code)
      ? "waiting"
      : "attention",
    since,
  };
}

function questionDraft(facts: ItemPhaseFacts): Draft | null {
  const open = facts.questions.find((question) => question.status === "open");
  if (open)
    return {
      code: "question",
      text: `Waiting for your answer · ${QUESTION_KINDS[open.kind] ?? "question"}`,
      kind: "attention",
      since: open.createdAt,
      subject: open.kind,
    };
  const queued = facts.questions[0];
  if (queued)
    return {
      code: "question_queued",
      text: `Waiting to present ${QUESTION_KINDS[queued.kind] ?? "a question"}`,
      kind: "attention",
      since: null,
      subject: queued.kind,
    };
  return null;
}

function startDraft(
  facts: ItemPhaseFacts,
  runnerName: (id: string | null | undefined) => string | null,
): Draft | null {
  if (!facts.activity.claimedJob) return null;
  const live = facts.observations
    .filter(
      (row) =>
        row.source.startsWith("start:") &&
        row.itemVersion === facts.item.version &&
        (row.runId === null || row.runId === facts.item.currentRunId),
    )
    .sort((a, b) => b.startedAt - a.startedAt || b.operationId.localeCompare(a.operationId))[0];
  if (!live) return null;
  const runner = typeof live.context?.runnerId === "string" ? live.context.runnerId : null;
  const name = runnerName(runner);
  const text =
    live.code === "issue"
      ? `Sending work to ${name ?? "the runner"}`
      : (START_STEPS[live.code] ?? "Preparing the work");
  return {
    code: live.code,
    text,
    kind: "working",
    since: live.startedAt,
    lastSignalAt: live.lastSignalAt,
    subject: live.operationId,
  };
}

function holdDraft(
  facts: ItemPhaseFacts,
  audience: PhaseAudience,
  runnerName: (id: string | null | undefined) => string | null,
): Draft | null {
  const hold = facts.hold;
  if (facts.setupHold) {
    const setup = facts.setupHold;
    const name = runnerName(setup.runnerId);
    return {
      code: `setup_${setup.reason.replaceAll("-", "_")}`,
      text:
        setup.reason === "no-runner"
          ? "Waiting for an admin to set up a runner"
          : setup.reason === "no-agent-account"
            ? "Add an agent account"
            : `Sign in${on(name)}`,
      kind: "attention",
      since: setup.since,
      subject: `${setup.reason}:${setup.runnerId ?? ""}`,
    };
  }
  if (!hold?.reason) return null;
  const since = hold.since;
  if (hold.reason === "blocked")
    return {
      code: "blocked",
      text: `Blocked by ${issueList(visibleIssues(audience, hold.blockers))}`,
      kind: "waiting",
      since,
      subject: [...hold.blockers].sort().join(","),
    };
  if (hold.reason === "overlap")
    return {
      code: "overlap",
      text: `Waiting for ${issueList(visibleIssues(audience, hold.blockers.slice(0, 1)))} to merge first, then rebasing`,
      kind: "waiting",
      since: hold.overlapSince ?? since,
      subject: hold.blockers[0] ?? "",
    };
  if (HOLD_TEXT[hold.reason])
    return {
      code: hold.reason,
      text: HOLD_TEXT[hold.reason]!,
      kind: "waiting",
      since,
    };
  if (hold.reason !== "slot") return null;
  if (hold.pinnedRunnerId) {
    const name = runnerName(hold.pinnedRunnerId);
    return {
      code: "pinned_slot",
      text: name
        ? `Waiting for a slot on ${name}, where the session runs`
        : "Waiting for a slot on the runner where the session runs",
      kind: "waiting",
      since: hold.pinnedSince ?? since,
      subject: hold.pinnedRunnerId,
    };
  }
  const blocker = hold.blockers[0];
  const missing = blocker === undefined ? undefined : MISSING_BY_TEXT.get(blocker);
  if (missing) return missingDraft(missing, audience, since);
  const fullDetail = audience.kind === "dashboard" && audience.runnerNames === "all";
  if (facts.queuePosition !== null)
    return {
      code: "runner_queue",
      text:
        facts.queuePosition > 1
          ? `Waiting for a runner (${facts.queuePosition - 1} ${facts.queuePosition === 2 ? "item" : "items"} ahead)`
          : "Waiting for a runner",
      kind: "waiting",
      since,
    };
  return {
    code: "runner_wait",
    text: fullDetail && blocker ? blocker : "Waiting for a runner",
    kind: "waiting",
    since,
    subject: fullDetail ? blocker : undefined,
  };
}

function workDraft(
  facts: ItemPhaseFacts,
  runnerName: (id: string | null | undefined) => string | null,
): Draft | null {
  const work = facts.work;
  if (!work?.live) return null;
  const name = runnerName(work.runnerId);
  if (work.acknowledgedAt === null)
    return {
      code: "accept_wait",
      text: `Waiting for ${name ?? "the runner"} to accept the work`,
      kind: "waiting",
      since: null,
      subject: `${work.runnerId}:${work.generation}`,
    };
  if (!work.reported)
    return {
      code: "preparing",
      text: `Preparing${on(name)}`,
      kind: "working",
      since: work.acknowledgedAt,
      subject: `${work.runnerId}:${work.generation}`,
    };
  return {
    code: "agent_working",
    text: `Agent working${on(name)}`,
    kind: "working",
    since: null,
    subject: `${work.runnerId}:${work.generation}`,
  };
}

function waitDraft(facts: ItemPhaseFacts, audience: PhaseAudience, now: number): Draft | null {
  const { usagePause, slotWait, ciWaitSince } = facts.activity;
  if (usagePause && usagePause.resumeAt > now)
    return {
      code: "agent_quota",
      text: `Waiting for agent quota until ${new Date(usagePause.resumeAt).toISOString().slice(11, 16)} UTC`,
      kind: "waiting",
      since: usagePause.pausedAt,
      subject: String(usagePause.resumeAt),
    };
  if (slotWait)
    return {
      code: "slot_wait",
      text:
        audience.kind === "dashboard" && audience.runnerNames === "all" && slotWait.runners.length
          ? `Waiting for a slot on ${slotWait.runners.join(", ")}`
          : "Waiting for a runner slot",
      kind: "waiting",
      since: slotWait.since,
    };
  if (ciWaitSince !== null)
    return {
      code: "ci_wait",
      text: "Waiting for GitHub CI",
      kind: "waiting",
      since: ciWaitSince,
    };
  return null;
}

function draftFor(
  facts: ItemPhaseFacts,
  now: number,
  audience: PhaseAudience,
  runnerNames: ReadonlyMap<string, string>,
): Draft {
  const state = facts.item.state;
  const entered = facts.entry?.at ?? (state === "planning" ? facts.item.createdAt : null);
  const runnerName = visibleRunnerName(audience, runnerNames);
  const inactive = INACTIVE[state];
  if (inactive) return { code: inactive[0], text: inactive[1], kind: "inactive", since: entered };
  if (state === "failed")
    return { code: "failed", text: "Work stopped", kind: "attention", since: entered };
  if (state === "awaiting_input")
    return (
      questionDraft(facts) ?? {
        code: "question",
        text: "Waiting for your answer",
        kind: "attention",
        since: entered,
      }
    );
  const question = questionDraft(facts);
  if (question?.code === "question") return question;
  const start = startDraft(facts, runnerName);
  const wait = waitDraft(facts, audience, now);
  if (state === "queued")
    return (
      start ??
      question ??
      wait ??
      holdDraft(facts, audience, runnerName) ?? {
        code: "queued",
        text: "Queued",
        kind: "waiting",
        since: entered,
      }
    );
  if (state === "running" || state === "recovering") {
    const found = wait ?? start ?? workDraft(facts, runnerName);
    if (found) return found;
    if (state === "recovering")
      return {
        code: "recovering",
        text: "Recovering an interrupted turn",
        kind: "waiting",
        since: entered,
      };
  }
  if (state === "verifying") {
    const found = wait ?? start;
    if (found) return found;
    if (facts.activity.liveJob || facts.work?.live)
      return { code: "verifying", text: "Verifying the work", kind: "working", since: entered };
  }
  if (state === "merge_queue")
    return { code: "merge_wait", text: "Waiting for merge turn", kind: "waiting", since: entered };
  return {
    code: "no_activity",
    text: "No current activity reported",
    kind: "unknown",
    since: null,
    lastSignalAt: entered,
  };
}

function occurrence(itemId: string, version: number, draft: Draft): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        itemId,
        draft.code,
        draft.subject ?? null,
        draft.since ?? null,
        draft.since === null ? version : null,
      ]),
    )
    .digest("base64url");
}

export function* currentPhasesForItemsSteps(
  q: Q,
  items: readonly { id: string }[],
  now: number,
  audience: PhaseAudience,
): Steps<Map<string, ItemPhase>> {
  const facts = yield* itemPhaseFactsForItemsSteps(
    q,
    items.map((item) => item.id),
    now,
  );
  const phases = new Map<string, ItemPhase>();
  for (const [itemId, item] of facts.items) {
    if (item.item.workspaceId !== audience.workspaceId) continue;
    const draft = draftFor(item, now, audience, facts.runnerNames);
    phases.set(itemId, {
      currentPhase: {
        code: draft.code,
        text: draft.text,
        kind: draft.kind,
        since: iso(draft.since),
        lastSignalAt: iso(draft.lastSignalAt === undefined ? draft.since : draft.lastSignalAt),
      },
      occurrence: occurrence(itemId, item.item.version, draft),
    });
  }
  return phases;
}
