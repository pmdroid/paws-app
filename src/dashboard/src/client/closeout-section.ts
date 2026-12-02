import type {
  StatusCloseoutAttempt,
  StatusQuestion,
  StatusVerdict,
  VerdictDecision,
} from "../contract";
import { roundAttempt } from "./closeout";
import { esc } from "./format";

const DECISIONS: Record<VerdictDecision, string> = {
  accepted: "Accepted",
  rejected: "Rejected",
  exhausted: "Exhausted",
  running: "Running",
  blocked: "Blocked",
};

const CLOSEOUT_ASKS = new Set(["bypass", "rule", "risk", "rounds"]);

export function isCloseoutQuestion(question: StatusQuestion): boolean {
  return question.kind === "exhausted" || CLOSEOUT_ASKS.has(question.linkAsk?.kind ?? "");
}

export function closeoutSummary(
  verdict: StatusVerdict,
  attempts: readonly StatusCloseoutAttempt[],
  attempt: StatusCloseoutAttempt,
): string {
  const head = attempt.headSha ? ` at <code>${esc(attempt.headSha.slice(0, 7))}</code>` : "";
  const round = attempt.round ?? 1;
  const multiple = attempts.filter((entry) => (entry.round ?? 1) === round).length > 1;
  return `${DECISIONS[attempt.decision]}${head} · round ${round} of ${verdict.maxAttempts}${multiple ? ` · attempt ${roundAttempt(attempts, attempt)}` : ""}`;
}
