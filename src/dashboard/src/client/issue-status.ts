import type { ItemState, StatusCurrentPhase, StatusItem, StatusRun } from "../contract";
import { esc } from "./format";
import { CircleCheck, CircleDashed, CircleDot } from "lucide-react";
import { issueIcon } from "./issue-icons";
import type { Journey, JourneyStepId } from "./journey";

export type IssueStatusKind =
  | "working"
  | "waiting"
  | "decision"
  | "failed"
  | "paused"
  | "stopped"
  | "unavailable"
  | "done";

export interface IssueStatus {
  kind: IssueStatusKind;
  glyph: ItemState;
  label: string;
}

export interface IssueStatusInput {
  item: Pick<StatusItem, "state" | "doing" | "mergePhase"> & {
    currentPhase?: Pick<StatusCurrentPhase, "kind"> | undefined;
  };
  run: (Pick<StatusRun, "state" | "usagePause"> & { runner?: StatusRun["runner"] }) | undefined;
  journey: Pick<Journey, "step" | "tone" | "headline">;
  needsPerson: boolean;
  verdict?: string | undefined;
}

export function issueStatus({
  item,
  run,
  journey,
  needsPerson,
  verdict,
}: IssueStatusInput): IssueStatus {
  if (item.state === "merged") return { kind: "done", glyph: "merged", label: "Merged" };
  if (item.state === "completed") return { kind: "done", glyph: "merged", label: "Done" };
  if (needsPerson || item.state === "awaiting_input")
    return { kind: "decision", glyph: "awaiting_input", label: "Input needed" };
  if (run?.usagePause || run?.state === "paused" || item.doing?.kind === "paused")
    return { kind: "paused", glyph: "stopped", label: "Agent paused" };
  if (item.state === "stopped")
    return { kind: "stopped", glyph: "stopped", label: "Agent stopped" };
  if (verdict === "rejected")
    return { kind: "failed", glyph: "needs_human", label: "Closeout check failed" };
  if (item.state === "needs_human" || journey.tone === "failed")
    return { kind: "failed", glyph: "needs_human", label: "Failed" };
  const phase = item.currentPhase?.kind;
  if (phase === "unknown" || (item.doing?.stalled && phase !== "working" && phase !== "waiting"))
    return { kind: "unavailable", glyph: "queued", label: "Status unavailable" };
  if (item.state === "merge_queue")
    return item.mergePhase === "ci" || journey.step === "ci"
      ? { kind: "waiting", glyph: "verifying", label: "Waiting for CI" }
      : journey.step === "checking"
        ? { kind: "working", glyph: "verifying", label: "Closeout in progress" }
        : { kind: "waiting", glyph: "merge_queue", label: "In merge queue" };
  if (item.state === "queued" && item.doing?.kind === "vm")
    return { kind: "working", glyph: "running", label: "Starting issue VM" };
  if (item.state === "queued" || item.state === "planning" || phase === "waiting")
    return { kind: "waiting", glyph: "queued", label: "Waiting" };
  if (item.state === "verifying")
    return { kind: "working", glyph: "verifying", label: "Closeout in progress" };
  return {
    kind: "working",
    glyph: "running",
    label: run?.runner ? `Agent working on ${run.runner}` : "Agent working",
  };
}

export type IssueStageState = "done" | "current" | "upcoming" | "not_reached";

export interface IssueStage {
  id: IssueStageId;
  name: string;
  state: IssueStageState;
  text: string;
}

const ORDER = ["queued", "implementation", "fixes", "review", "closeout", "ci", "merge"] as const;
export type IssueStageId = (typeof ORDER)[number];

const NAMES: Record<IssueStageId, string> = {
  queued: "Queued",
  implementation: "Implementation",
  fixes: "Fixes",
  review: "Visual review",
  closeout: "Verification",
  ci: "CI",
  merge: "Merge",
};

const STAGE_OF: Record<JourneyStepId, IssueStageId | null> = {
  queued: "queued",
  implementing: "implementation",
  fixing: "fixes",
  review: "review",
  checking: "closeout",
  ci: "ci",
  merging: "merge",
  done: null,
};

const CURRENT_TEXT: Record<IssueStatusKind, string> = {
  working: "In progress",
  waiting: "Waiting",
  decision: "Needs you",
  failed: "Failed",
  paused: "Paused",
  stopped: "Stopped",
  unavailable: "No report",
  done: "Done",
};

export interface IssueStagesInput {
  journey: Pick<Journey, "step" | "fixRounds">;
  status: IssueStatus;
  closeout: boolean;
  visualReview: boolean;
  ci: boolean;
  merge: boolean;
}

export function issueStages(input: IssueStagesInput): IssueStage[] {
  const { journey, status } = input;
  const current = STAGE_OF[journey.step];
  const shown = new Set<IssueStageId>(["implementation"]);
  if (current) shown.add(current);
  if (journey.fixRounds > 0) shown.add("fixes");
  if (input.visualReview) shown.add("review");
  if (input.closeout || input.merge) shown.add("closeout");
  if (input.ci) shown.add("ci");
  if (input.merge) shown.add("merge");
  const at = current === null ? ORDER.length : ORDER.indexOf(current);
  const ended = status.kind === "stopped" || status.kind === "failed";
  return ORDER.filter((id) => shown.has(id)).map((id) => {
    const index = ORDER.indexOf(id);
    if (index < at) return { id, name: NAMES[id], state: "done", text: "Done" };
    if (index === at)
      return {
        id,
        name: NAMES[id],
        state: "current",
        text: CURRENT_TEXT[status.kind],
      };
    return ended
      ? { id, name: NAMES[id], state: "not_reached", text: "Not reached" }
      : { id, name: NAMES[id], state: "upcoming", text: "Pending" };
  });
}

export function stageStrip(stages: readonly IssueStage[]): string {
  if (!stages.length) return "";
  const rows = stages.map((stage) => {
    const current = stage.state === "current";
    const icon = current ? CircleDot : stage.state === "done" ? CircleCheck : CircleDashed;
    return `<li data-stage="${stage.id}" data-stage-state="${stage.state}"${current ? ' aria-current="step"' : ""}>${issueIcon(icon)}<span>${esc(stage.name)}</span><small>${esc(stage.text)}</small></li>`;
  });
  return `<section><h2>Progress</h2><ol class="issue-stages" aria-label="Issue stages">${rows.join("")}</ol></section>`;
}
