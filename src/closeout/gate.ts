import { decideCloseoutGate, runCloseoutGate, type GateInput } from "./run";
import type { CloseoutMirror, GateResult, RulecheckEvaluation } from "./types";

export type CloseoutDecision = "accepted" | "rejected" | "blocked" | "invalid";

export type CloseoutRunInput = {
  taskId: string;
  /** The Linear identifier the summary names, such as `PAS-367`. */
  taskLabel?: string;
  worktree: string;
  mirror?: CloseoutMirror;
  baseSha: string;
  headSha: string;
  rulecheck?: RulecheckEvaluation;
  rulecheckLater?: Promise<RulecheckEvaluation>;
  route?: GateInput["route"];
};

export type CloseoutVerdict = {
  decision: CloseoutDecision;
  exhausted: boolean;
  summary: string;
  result?: GateResult;
};

/**
 * Runs native Closeout in the worktree.
 * Command items and the Codex review item stay on this gate seam.
 */
export interface CloseoutGate {
  run(input: CloseoutRunInput): Promise<CloseoutVerdict>;
  /**
   * Decides the head from the evidence already recorded for it, without
   * running commands or the review. Completes an evaluation that waited
   * on a pending-human check.
   */
  decide(input: CloseoutRunInput): Promise<CloseoutVerdict>;
}

/** The gate inputs that stay the same for every candidate the gate evaluates. */
export type CloseoutGateOptions = Omit<
  GateInput,
  "worktree" | "mirror" | "taskId" | "taskLabel" | "base" | "head"
>;

/** Real gate. `run` evaluates once; a rejection is the host's to restart. */
export function createCloseoutGate(options: CloseoutGateOptions): CloseoutGate {
  const evaluate =
    (gate: (input: GateInput) => Promise<GateResult>) =>
    async (input: CloseoutRunInput): Promise<CloseoutVerdict> =>
      toVerdict(
        await gate({
          ...options,
          ...(input.rulecheck ? { rulecheck: input.rulecheck } : {}),
          ...(input.rulecheckLater ? { rulecheckLater: input.rulecheckLater } : {}),
          worktree: input.worktree,
          ...(input.mirror ? { mirror: input.mirror } : {}),
          taskId: input.taskId,
          ...(input.taskLabel ? { taskLabel: input.taskLabel } : {}),
          base: input.baseSha,
          head: input.headSha,
          ...(input.route ? { route: input.route } : {}),
        }),
      );
  return { run: evaluate(runCloseoutGate), decide: evaluate(decideCloseoutGate) };
}

function toVerdict(result: GateResult): CloseoutVerdict {
  const { summary } = result;
  if (result.outcome === "accepted") {
    return { decision: "accepted", exhausted: false, summary, result };
  }
  if (result.outcome === "invalid") {
    return { decision: "invalid", exhausted: false, summary, result };
  }
  const exhausted = result.outcome === "exhausted";
  const decision: CloseoutDecision =
    result.decision?.decision === "rejected" ? "rejected" : "blocked";
  return { decision, exhausted, summary, result };
}

export function awaitsVisualReview(result: GateResult | undefined): boolean {
  if (result?.outcome !== "blocked") return false;
  const open = (result.decision?.items ?? []).filter(
    (item) => item.state !== "passed" && item.state !== "failed" && item.state !== "skipped",
  );
  return (
    open.length > 0 && open.every((item) => item.kind === "evidence" && item.state === "missing")
  );
}
