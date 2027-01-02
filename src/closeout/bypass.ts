import { POLICY_VALID_ID } from "../closeout-spec";
import type { Evaluation } from "./run";

export type CloseoutBypass = {
  questionId: string;
  taskId: string;
  base: string;
  head: string;
  policyDigest: string;
  checkIds: readonly string[];
  actor: string;
  actorName?: string;
  reason: string;
  at: number;
};

export function bypassable(check: { id: string; state: string }): boolean {
  if (check.id === POLICY_VALID_ID) return false;
  return check.state === "failed" || check.state === "exhausted" || check.state === "independence";
}

export function applyBypasses(
  evaluation: Evaluation,
  approvals: readonly CloseoutBypass[],
): Evaluation {
  const decision = evaluation.decision;
  if (!decision || !decision.policy.digest || evaluation.outcome === "invalid") return evaluation;
  const used = approvals.filter(
    (approval) =>
      approval.taskId === decision.candidate.task &&
      approval.base === decision.base &&
      approval.head === decision.head &&
      approval.policyDigest === decision.policy.digest &&
      approval.actor.trim() !== "" &&
      approval.reason.trim() !== "" &&
      approval.checkIds.length > 0 &&
      !approval.checkIds.includes(POLICY_VALID_ID) &&
      approval.checkIds.every((id) =>
        decision.items.some(
          (item) =>
            item.id === id &&
            (bypassable(item) ||
              (item.kind !== "verify" && ["missing", "passed", "skipped"].includes(item.state))),
        ),
      ),
  );
  if (used.length === 0) return evaluation;
  const ids = new Set(used.flatMap((approval) => [...approval.checkIds]));
  const remaining = decision.items.filter(
    (item) =>
      item.state !== "passed" &&
      (item.state !== "skipped" || item.message === "setup failed") &&
      !ids.has(item.id),
  );
  const open = remaining.filter((item) => item.state !== "waiting");
  const outcome =
    remaining.length === 0
      ? "accepted"
      : remaining.some((item) => item.state === "exhausted")
        ? "exhausted"
        : open.length > 0 && open.every((item) => item.state === "failed")
          ? "rejected"
          : "blocked";
  return { ...evaluation, outcome, bypasses: used };
}

export function bypassSummary(
  approvals: readonly Omit<CloseoutBypass, "taskId" | "base" | "at">[],
): string {
  const flat = (text: string) => text.replace(/\s+/g, " ").trim();
  return [
    "Bypassed checks:",
    ...approvals.flatMap((approval) =>
      approval.checkIds.map(
        (id) =>
          `- ${id}: ${flat(approval.reason)} — approved by ${flat(approval.actorName || approval.actor)} in Paws for head ${approval.head} and policy ${approval.policyDigest} (question ${approval.questionId}).`,
      ),
    ),
  ].join("\n");
}
