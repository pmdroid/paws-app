export type AcceptRow = {
  head: string;
  policyDigest: string | null;
  recheckDigest?: string | null;
};

export type MergeFacts = {
  head: string;
  headMoved: boolean;
  accept: AcceptRow | null;
  policyDigest: string | null;
  policyUnreadable?: string;
  recheckDigest?: string | null;
  containsMain: boolean;
  apart?: boolean;
  ci: "green" | "pending" | "failed";
  unresolvedThreads: number;
  protection: "satisfied" | "review_required" | "changes_requested" | "unreadable";
  riskApproval: RiskApproval;
};

export type RiskApproval = "not_required" | "approved" | "missing";

export type MergeBlock =
  | "head_moved"
  | "behind_main"
  | "policy_unreadable"
  | "not_accepted"
  | "ci_failed"
  | "ci_pending"
  | "risk_approval"
  | "review_threads"
  | "review_unreadable"
  | "protection";

export type Mergeable = { ok: true } | { ok: false; block: MergeBlock };

export function mergeable(facts: MergeFacts): Mergeable {
  if (facts.headMoved) return { ok: false, block: "head_moved" };
  if (facts.policyUnreadable !== undefined) return { ok: false, block: "policy_unreadable" };
  if (!facts.containsMain && facts.apart !== true) return { ok: false, block: "behind_main" };
  if (!closeoutAccepted(facts)) return { ok: false, block: "not_accepted" };
  if (facts.ci === "failed") return { ok: false, block: "ci_failed" };
  if (facts.ci === "pending") return { ok: false, block: "ci_pending" };
  if (facts.riskApproval === "missing") return { ok: false, block: "risk_approval" };
  if (facts.unresolvedThreads > 0) return { ok: false, block: "review_threads" };
  if (facts.protection === "unreadable") return { ok: false, block: "review_unreadable" };
  if (facts.protection !== "satisfied") return { ok: false, block: "protection" };
  return { ok: true };
}

export function closeoutAccepted({
  accept,
  head,
  policyDigest,
  recheckDigest,
}: MergeFacts): boolean {
  if (accept === null || accept.head !== head) return false;
  if (policyDigest === "") return true;
  if (accept.policyDigest === null || policyDigest === null) return false;
  if (accept.policyDigest === policyDigest) return true;
  return (
    accept.recheckDigest !== undefined &&
    accept.recheckDigest !== null &&
    accept.recheckDigest === recheckDigest
  );
}
