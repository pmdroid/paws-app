import { detailGlyph } from "./issue-detail";
import type {
  ItemState,
  StatusCiWait,
  StatusCurrentPhase,
  StatusItem,
  StatusItemEvent,
  StatusRun,
  StatusVisualReview,
} from "../contract";

type JourneyItem = Pick<
  StatusItem,
  "state" | "timeline" | "doing" | "mergeQueue" | "mergePhase" | "session"
> & {
  links?: StatusItem["links"];
  visualReviews?: readonly Pick<StatusVisualReview, "round" | "state">[];
};
type JourneyRun = Pick<StatusRun, "usagePause">;
import { ciMinutes } from "./github-ci";
import { doingLabel } from "./doing";
import { esc, utcClock } from "./format";
import { phaseActivityHtml, phaseTimeHtml } from "./current-phase";

export type JourneyStepId =
  | "queued"
  | "implementing"
  | "checking"
  | "review"
  | "fixing"
  | "ci"
  | "merging"
  | "done";
type Tone = "now" | "needs" | "failed" | "done";

export interface Journey {
  step: JourneyStepId;
  pill: [string, string];
  review: { round: number; state: string } | null;
  tone: Tone;
  headline: string;
  reason: string;
  fixLabel: string | null;
  fixRounds: number;
}

const FIXES: Record<string, { label: string; reason: string }> = {
  conflict: {
    label: "Fixing merge conflicts",
    reason:
      "Main moved under this pull request. The agent is rebasing onto main and resolving the conflicts.",
  },
  findings: {
    label: "Fixing review comments",
    reason: "Closeout found problems. The agent is fixing the findings.",
  },
  review: {
    label: "Fixing review comments",
    reason: "A reviewer asked for changes on the pull request. The agent is addressing them.",
  },
  ci: {
    label: "Fixing CI",
    reason: "CI failed on the pull request. The agent is fixing it.",
  },
};

const CLOSEOUT_STOPS: Record<string, { headline: string; reason: string; tone: Tone }> = {
  blocked: {
    headline: "Closeout blocked",
    reason: "Closeout stopped and needs a decision. It is below.",
    tone: "needs",
  },
  exhausted: {
    headline: "Closeout exhausted",
    reason: "Closeout used every attempt without passing. A decision is waiting below.",
    tone: "needs",
  },
  rejected: {
    headline: "Closeout failed",
    reason: "Closeout rejected the work.",
    tone: "failed",
  },
};

const FROM_STEP: Record<string, JourneyStepId> = {
  queued: "queued",
  running: "implementing",
  recovering: "implementing",
  verifying: "checking",
  merge_queue: "merging",
};

/** Work started in Paws with no Linear issue: it has no Linear session or Linear link. */
export function sourcelessItem(
  item: Pick<StatusItem, "session"> & { links?: StatusItem["links"] },
) {
  return (
    item.session === undefined &&
    !(item.links ?? []).some((link) => {
      try {
        return new URL(link.href).hostname === "linear.app";
      } catch {
        return false;
      }
    })
  );
}

function lastIndex(events: readonly StatusItemEvent[], match: (event: StatusItemEvent) => boolean) {
  for (let index = events.length - 1; index >= 0; index--) if (match(events[index]!)) return index;
  return -1;
}

function currentFix(item: Pick<StatusItem, "timeline">): string | null {
  const events = item.timeline ?? [];
  const restart = lastIndex(events, (event) => event.kind === "restart");
  if (restart < 0) return null;
  const turnEnded = lastIndex(events, (event) => event.event === "turn_ended");
  const reason = events[restart]!.reason ?? "";
  return restart > turnEnded && FIXES[reason] ? reason : null;
}

function fixRounds(item: Pick<StatusItem, "timeline">): number {
  return (item.timeline ?? []).filter(
    (event) => event.kind === "restart" && FIXES[event.reason ?? ""] !== undefined,
  ).length;
}

function lastFrom(item: Pick<StatusItem, "timeline">): JourneyStepId {
  const last = item.timeline?.findLast((event) => event.kind !== "ci_rerun");
  return (last && FROM_STEP[last.from]) ?? "implementing";
}

function journeyBase(
  item: JourneyItem,
  run: JourneyRun | undefined,
  verdict: { attempt?: number; maxAttempts?: number; decision?: string } | undefined,
): Omit<Journey, "pill" | "review"> {
  const fix = currentFix(item);
  const rounds = fixRounds(item);
  const last = [...(item.timeline ?? [])]
    .reverse()
    .find((event) => event.kind === "restart" && FIXES[event.reason ?? ""]);
  const fixLabel = fix ? FIXES[fix]!.label : last ? FIXES[last.reason!]!.label : null;
  const base = { fixLabel, fixRounds: rounds };
  const doing = doingLabel(item);
  const stop = CLOSEOUT_STOPS[verdict?.decision ?? ""];
  if (stop && ["verifying", "awaiting_input", "needs_human"].includes(item.state))
    return {
      ...base,
      step: "checking",
      tone: stop.tone,
      headline: stop.headline,
      reason: stop.reason,
    };
  const withDoing = (reason: string) => (doing ? `${reason} ${doing}.` : reason);
  switch (item.state) {
    case "merged":
      return {
        ...base,
        step: "done",
        tone: "done",
        headline: "Merged",
        reason: "The pull request is merged. Nothing left to do.",
      };
    case "completed":
      return {
        ...base,
        step: "done",
        tone: "done",
        headline: "Done",
        reason: "The requested response is complete.",
      };
    case "stopped":
      return {
        ...base,
        step: lastFrom(item),
        tone: "failed",
        headline: "Stopped",
        // Work started in Paws has no Linear session to restart from.
        reason: sourcelessItem(item)
          ? "Execution stopped with nothing to ask."
          : "Execution stopped with nothing to ask. Restart it from its Linear session.",
      };
    case "awaiting_input":
    case "needs_human":
      return {
        ...base,
        step: ["exhausted", "blocked", "rejected", "running"].includes(verdict?.decision ?? "")
          ? "checking"
          : lastFrom(item),
        tone: "needs",
        headline: "Needs you",
        reason: doing ?? "A decision is waiting below.",
      };
    case "merge_queue": {
      if (item.mergePhase === "ci")
        return {
          ...base,
          step: "ci",
          tone: "now",
          headline: "Waiting for CI",
          reason: "Closeout accepted this head. Paws merges once the required checks pass.",
        };
      if (verdict?.decision === "running")
        return {
          ...base,
          step: "checking",
          tone: "now",
          headline: "Checking",
          reason: "Closeout is verifying the work again before the merge.",
        };
      const position = item.mergeQueue?.position;
      return {
        ...base,
        step: "merging",
        tone: "now",
        headline: "Waiting to merge",
        reason: position
          ? `Closeout accepted the work. It is #${position} in the merge queue.`
          : "Closeout accepted the work. The merge lane takes it next.",
      };
    }
    case "verifying":
      return {
        ...base,
        step: "checking",
        tone: "now",
        headline: "Checking",
        reason: withDoing(
          verdict?.attempt && verdict.maxAttempts
            ? `Closeout is verifying the work, attempt ${verdict.attempt} of ${verdict.maxAttempts}.`
            : "Closeout is running the checks and reviews.",
        ),
      };
    case "queued":
    case "planning":
      if (fix)
        return {
          ...base,
          step: "fixing",
          tone: "now",
          headline: FIXES[fix]!.label,
          reason: withDoing(`${FIXES[fix]!.reason} It starts as soon as a runner is free.`),
        };
      return {
        ...base,
        step: "queued",
        tone: "now",
        headline: "Queued",
        reason: doing ?? "Waiting for a runner slot or a blocking issue.",
      };
    default:
      if (run?.usagePause)
        return {
          ...base,
          step: fix ? "fixing" : "implementing",
          tone: "now",
          headline: "Paused · usage limit",
          reason: `${run.usagePause.agent} usage limit reached; resumes at ${run.usagePause.resumeAt.slice(0, 10)} ${utcClock(run.usagePause.resumeAt)} UTC.`,
        };
      if (fix)
        return {
          ...base,
          step: "fixing",
          tone: "now",
          headline: FIXES[fix]!.label,
          reason: withDoing(FIXES[fix]!.reason),
        };
      return {
        ...base,
        step: "implementing",
        tone: "now",
        headline: "Implementing",
        reason:
          item.doing?.phase === "preparing"
            ? `${doing}.`
            : withDoing("The agent is working on the issue."),
      };
  }
}

export function journey(
  item: JourneyItem,
  run: JourneyRun | undefined,
  verdict: { attempt?: number; maxAttempts?: number; decision?: string } | undefined,
): Journey {
  const value = journeyBase(item, run, verdict);
  const last = item.visualReviews?.at(-1);
  const waiting = last?.state === "waiting" && item.state === "awaiting_input";
  const review = last ? { round: last.round, state: last.state } : null;
  if (waiting)
    return {
      ...value,
      step: "review",
      tone: "needs",
      headline: `Waiting for visual review · round ${last.round}`,
      reason: "Screenshots of the changed screens are waiting for a person to accept them.",
      pill: ["awaiting_input", "Waiting for visual review"],
      review,
    };
  return { ...value, pill: pillFor(value, run), review };
}

function pillFor(
  value: Omit<Journey, "pill" | "review">,
  run: JourneyRun | undefined,
): [string, string] {
  if (run?.usagePause) return ["running usage-limit", "Paused · usage limit"];
  if (value.tone === "needs") return ["awaiting_input", value.headline];
  if (value.tone === "failed") return ["stopped", value.headline];
  if (value.tone === "done") return ["merged", value.headline];
  const tones: Record<JourneyStepId, string> = {
    queued: "queued",
    implementing: "running",
    checking: "verifying",
    review: "awaiting_input",
    fixing: "running",
    ci: "verifying",
    merging: "merge_queue",
    done: "merged",
  };
  return [tones[value.step], value.headline];
}

type BarStep = "queued" | "working" | "closeout" | "ci" | "merging" | "done";

const BAR_OF: Record<JourneyStepId, BarStep> = {
  queued: "queued",
  implementing: "working",
  review: "working",
  fixing: "working",
  checking: "closeout",
  ci: "ci",
  merging: "merging",
  done: "done",
};

const BAR_ORDER: readonly BarStep[] = ["queued", "working", "closeout", "ci", "merging", "done"];

function count(value: number, word: string): string {
  return `${value} ${word}${value === 1 ? "" : "s"}`;
}

export function journeyStepper(
  value: Journey,
  notes: {
    queue?: number | undefined;
    timeline?: readonly StatusItemEvent[] | undefined;
    delegated?: string | undefined;
    closeout?: string | undefined;
    ciWait?: StatusCiWait | undefined;
    ciFailed?: number;
    generatedAt?: string;
    merged?: boolean;
    showActivity?: boolean;
    phase?: StatusCurrentPhase | undefined;
  } = {},
): string {
  const events = notes.timeline ?? [];
  const turns = events.filter((event) => event.event === "dispatched").length;
  const rounds = events.filter(
    (event) => event.kind !== "ci_rerun" && event.to === "verifying",
  ).length;
  const { ciWait, ciFailed, generatedAt } = notes;
  const ciDetail = ciFailed
    ? `${count(ciFailed, "required check")} failed`
    : ciWait
      ? `${ciWait.passed} of ${ciWait.total} checks${ciWait.startedAt && generatedAt ? ` · ${ciMinutes(ciWait.startedAt, generatedAt)} min` : ""}`
      : "";
  const details: Record<BarStep, string[]> = {
    queued: [notes.delegated ?? ""],
    working: [
      turns ? count(turns, "turn") : "",
      value.fixRounds ? `${value.fixRounds} ${value.fixRounds === 1 ? "fix" : "fixes"}` : "",
      value.review ? `visual review · round ${value.review.round}` : "",
    ],
    closeout: [rounds ? count(rounds, "round") : "", notes.closeout ?? ""],
    ci: [ciDetail],
    merging: [notes.queue ? `position ${notes.queue}` : ""],
    done: [],
  };
  const names = [
    "Queued",
    "Working",
    "Closeout",
    "Waiting for CI",
    "Merge queue",
    notes.merged === false ? "Done" : "Merged",
  ];
  const glyphs: readonly ItemState[] = [
    "queued",
    "running",
    "verifying",
    "verifying",
    "merge_queue",
    "merged",
  ];
  const current = BAR_ORDER.indexOf(BAR_OF[value.step]);
  const marks = BAR_ORDER.map((id, index) => {
    const here = index === current;
    const failed = id === "ci" && ciFailed;
    const glyph = failed
      ? "needs_human"
      : index < current
        ? "merged"
        : index > current
          ? "queued"
          : glyphs[index]!;
    const detail = details[id].filter(Boolean).join(" · ");
    return `<li class="run-step${index > current ? " wait" : here ? " bg-[var(--g1)]" : ""}"${here ? ' aria-current="step"' : ""}${id === "ci" && (failed || here) ? ` data-ci-step="${failed ? "failed" : "waiting"}"` : ""}><span class="issue-step-label"><span aria-hidden="true">${detailGlyph(glyph)}</span>${names[index]}</span><span class="issue-step-detail" title="${esc(detail)}">${esc(detail)}</span></li>`;
  }).join("");
  const { phase } = notes;
  const activity =
    phase && generatedAt
      ? notes.showActivity === false
        ? `<p class="journey-activity muted" data-current-phase="${esc(phase.kind)}"><span class="phase-time">${phaseTimeHtml(phase, generatedAt, "line")}</span></p>`
        : phaseActivityHtml(phase, generatedAt)
      : notes.showActivity === false
        ? ""
        : `<p class="journey-activity"><b id="journey-now">${esc(value.headline)}${/[.!?]$/.test(value.headline) ? "" : "."}</b> <span>${esc(value.reason)}</span></p>`;
  return `<section class="journey"${activity.includes('id="journey-now"') ? ' aria-labelledby="journey-now"' : ""}>
    ${activity}
    <ol class="journey-stepper" aria-label="Issue progress">${marks}</ol></section>`;
}
