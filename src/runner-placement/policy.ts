import type { Q, Steps } from "../db";

type PolicyRunner = { ownerId: string; isolation: string };

export type WorkAccountPolicy = {
  /** Whose agent accounts must be signed in before the work can start. */
  payer: { workspaceId: string; ownerUserId: string | null };
  /** Null when new work may run on the runner. */
  runnerRefusal(runner: PolicyRunner): "personal" | "not-yours" | null;
  /** Whether the runner carries the payer's own accounts. */
  carriesPayer(runner: Pick<PolicyRunner, "ownerId">): boolean;
  /** Whether an account that is bound to an allowed runner may pay. */
  mayPay(account: { ownerUserId: string | null }): boolean;
};

/* Why: The one place that decides whose agent account pays for work and which runners may take it. It reads inside the caller's transaction, so placement and its admission check get the same answer. */
// oxlint-disable-next-line require-yield
export function* workAccountPolicySteps(
  _q: Q,
  input: { workspaceId: string; requesterId: string | null },
): Steps<WorkAccountPolicy> {
  const { workspaceId, requesterId } = input;
  const carriesPayer = (runner: Pick<PolicyRunner, "ownerId">) =>
    requesterId !== null && runner.ownerId === requesterId;
  return {
    payer: { workspaceId, ownerUserId: requesterId },
    // Invariant: Work runs only in a VM made for it. A personal runner keeps the turn it has and takes no other.
    runnerRefusal: (runner) =>
      runner.isolation === "issue_vm" ? null : carriesPayer(runner) ? "personal" : "not-yours",
    carriesPayer,
    /* Why: A VM carries the accounts of the member it was made for. When its item passes to another member, that VM and those accounts finish the work, so any member's account counts here. */
    mayPay: (account) => account.ownerUserId !== null,
  };
}
