import type { ItemState, StatusCurrentPhase, StatusItem, StatusRun } from "../contract";
import { esc } from "./format";
import { detailGlyph } from "./issue-detail";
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
  run: Pick<StatusRun, "state" | "usagePause"> | undefined;
  journey: Pick<Journey, "step" | "tone" | "headline">;
  needsPerson: boolean;
  verdict?: string | undefined;
  takenOver?: boolean;
}

export function issueStatus({
  item,
  run,
  journey,
  needsPerson,
  verdict,
  takenOver,
}: IssueStatusInput): IssueStatus {
  if (item.state === "merged") return { kind: "done", glyph: "merged", label: "Merged" };
  if (item.state === "completed") return { kind: "done", glyph: "merged", label: "Done" };
  if (needsPerson || item.state === "awaiting_input")
    return { kind: "decision", glyph: "awaiting_input", label: "Needs your decision" };
  if (run?.usagePause || run?.state === "paused" || item.doing?.kind === "paused")
    return { kind: "paused", glyph: "stopped", label: "Paused" };
  if (takenOver && item.state === "needs_human")
    return { kind: "stopped", glyph: "stopped", label: "Taken over" };
  if (item.state === "stopped") return { kind: "stopped", glyph: "stopped", label: "Stopped" };
  if (item.state === "needs_human" || verdict === "rejected" || journey.tone === "failed")
    return { kind: "failed", glyph: "needs_human", label: "Failed" };
  const phase = item.currentPhase?.kind;
  if (phase === "unknown" || (item.doing?.stalled && phase !== "working" && phase !== "waiting"))
    return { kind: "unavailable", glyph: "queued", label: "Status unavailable" };
  if (item.state === "merge_queue")
    return item.mergePhase === "ci" || journey.step === "ci"
      ? { kind: "waiting", glyph: "verifying", label: "Waiting for CI" }
      : journey.step === "checking"
        ? { kind: "working", glyph: "verifying", label: "Checking" }
        : { kind: "waiting", glyph: "merge_queue", label: "Waiting to merge" };
  if (item.state === "queued" || item.state === "planning" || phase === "waiting")
    return { kind: "waiting", glyph: "queued", label: "Waiting" };
  return {
    kind: "working",
    glyph: item.state === "verifying" ? "verifying" : "running",
    label: item.state === "verifying" ? "Checking" : "Working",
  };
}

export type IssueStageId =
  | "queued"
  | "implementation"
  | "fixes"
  | "review"
  | "closeout"
  | "ci"
  | "merge";

export type IssueStageState = "done" | "current" | "upcoming" | "not_reached";

export interface IssueStage {
  id: IssueStageId;
  name: string;
  state: IssueStageState;
  glyph: ItemState;
  text: string;
}

const ORDER: readonly IssueStageId[] = [
  "queued",
  "implementation",
  "fixes",
  "review",
  "closeout",
  "ci",
  "merge",
];

const NAMES: Record<IssueStageId, string> = {
  queued: "Queued",
  implementation: "Implementation",
  fixes: "Fixes",
  review: "Visual review",
  closeout: "Closeout",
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
    if (index < at) return { id, name: NAMES[id], state: "done", glyph: "merged", text: "Done" };
    if (index === at)
      return {
        id,
        name: NAMES[id],
        state: "current",
        glyph: status.glyph,
        text: CURRENT_TEXT[status.kind],
      };
    return ended
      ? { id, name: NAMES[id], state: "not_reached", glyph: "queued", text: "Not reached" }
      : { id, name: NAMES[id], state: "upcoming", glyph: "queued", text: "Not started" };
  });
}

export function stageStrip(stages: readonly IssueStage[]): string {
  return `<ol class="issue-stages" aria-label="Issue stages">${stages
    .map(
      (stage) =>
        `<li data-stage="${stage.id}" data-stage-state="${stage.state}"${stage.state === "current" ? ' aria-current="step"' : ""}><span class="issue-stage-name">${detailGlyph(stage.glyph)}${esc(stage.name)}</span><span class="issue-stage-text">${esc(stage.text)}</span></li>`,
    )
    .join("")}</ol>`;
}
