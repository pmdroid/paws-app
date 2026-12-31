import type { ItemState, StatusCurrentPhase, StatusItem, StatusRun } from "../contract";

import type { Journey } from "./journey";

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
