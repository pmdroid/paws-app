import { decideCloseoutGate, runCloseoutGate, type GateInput } from "./run";
import type { CloseoutMirror, GateResult, RulecheckEvaluation } from "./types";

export type CloseoutDecision = "accepted" | "rejected" | "blocked" | "invalid";

export type CloseoutRunInput = {
  taskId: string;
  taskLabel?: string;
  worktree: string;
  mirror?: CloseoutMirror;
  baseSha: string;
  headSha: string;
  rulecheck?: RulecheckEvaluation;
  route?: GateInput["route"];
};

export type CloseoutVerdict = {
  decision: CloseoutDecision;
  exhausted: boolean;
  summary: string;
  result?: GateResult;
};

export interface CloseoutGate {
  run(input: CloseoutRunInput): Promise<CloseoutVerdict>;
  decide(input: CloseoutRunInput): Promise<CloseoutVerdict>;
}

export type CloseoutGateOptions = Omit<
  GateInput,
  "worktree" | "mirror" | "taskId" | "taskLabel" | "base" | "head"
>;

export function createCloseoutGate(options: CloseoutGateOptions): CloseoutGate {
  const evaluate =
    (gate: (input: GateInput) => Promise<GateResult>) =>
    async (input: CloseoutRunInput): Promise<CloseoutVerdict> =>
      toVerdict(
        await gate({
          ...options,
          ...(input.rulecheck ? { rulecheck: input.rulecheck } : {}),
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
    open.length > 0 &&
    open.every(
      (item) =>
        item.state === "missing" && (item.kind === "evidence" || item.stage?.visualReview === true),
    )
  );
}
