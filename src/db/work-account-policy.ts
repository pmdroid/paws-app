import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { accountTypeAllowed, type AccountHolder } from "./agent-accounts";
import type { Q, Steps } from "./db";
import { readRequiredAccountsSteps } from "./required-accounts";
import { workPayerSteps, type WorkPayer } from "./work-payer";

type PolicyRunner = { ownerId: string; isolation: string };

export type WorkAccountPolicy = {
  payer: AccountHolder;
  // Invariant: Null means that new work may run on the runner.
  runnerRefusal(runner: PolicyRunner): "personal" | "not-yours" | null;
  carriesPayer(runner: Pick<PolicyRunner, "ownerId">): boolean;
  // Invariant: The one test of the payer's kind: a workspace key, or a member's own account.
  paysAs(account: { ownerUserId: string | null }): boolean;
  // Invariant: Ask this only for an account that is bound to an allowed runner.
  mayPay(account: {
    ownerUserId: string | null;
    agent: string;
    auth: "subscription" | "api_key" | null;
  }): boolean;
};

export function* ranTurnOnSteps(q: Q, itemId: string, payer: WorkPayer): Steps<boolean> {
  const { run, runnerWork: w, runnerCommandAccount: c, agentAccount: a } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: c.commandId })
      .from(run)
      .innerJoin(w, eq(w.runId, run.id))
      .innerJoin(c, and(eq(c.commandId, w.commandId), eq(c.workspaceId, w.workspaceId)))
      .innerJoin(a, eq(a.id, c.accountId))
      .where(
        and(
          eq(run.itemId, itemId),
          payer === "workspace" ? isNull(a.ownerUserId) : isNotNull(a.ownerUserId),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

/* Why: A stricter sign-in rule applies to new work. An item that already ran a turn on a member's account finishes on the accounts it could use before. Turns on a workspace key don't count, because the rule never applied to them. */
function* requiredTypesSteps(q: Q, workspaceId: string, itemId?: string) {
  const types: AccountHolder["types"] = {};
  for (const [agent, required] of Object.entries(yield* readRequiredAccountsSteps(q, workspaceId)))
    if (required && required !== "either") types[agent] = required;
  return itemId && Object.keys(types).length && (yield* ranTurnOnSteps(q, itemId, "member"))
    ? {}
    : types;
}

/* Why: The one place that decides whose agent account pays for work and which runners may take it. It reads inside the caller's transaction, so placement and its admission check get the same answer. */
export function* workAccountPolicySteps(
  q: Q,
  input: { workspaceId: string; requesterId: string | null; itemId?: string },
): Steps<WorkAccountPolicy> {
  const { workspaceId, requesterId } = input;
  const carriesPayer = (runner: Pick<PolicyRunner, "ownerId">) =>
    requesterId !== null && runner.ownerId === requesterId;
  // Why: Without a requester this is upkeep, such as a model probe or an alert, and no work to refuse.
  const workspace = (yield* workPayerSteps(q, workspaceId, input.itemId)) === "workspace";
  const types =
    requesterId === null || workspace
      ? {}
      : yield* requiredTypesSteps(q, workspaceId, input.itemId);
  const paysAs = (account: { ownerUserId: string | null }) =>
    (account.ownerUserId === null) === workspace;
  return {
    paysAs,
    payer: { workspaceId, ownerUserId: workspace ? null : requesterId, types, workspace },
    // Invariant: Work runs only in a VM made for it. A personal runner keeps the turn it has and takes no other.
    runnerRefusal: (runner) =>
      runner.isolation === "issue_vm" ? null : carriesPayer(runner) ? "personal" : "not-yours",
    carriesPayer,
    /* Why: A VM carries the accounts of the member it was made for. When its item passes to another member, that VM and those accounts finish the work, so any member's account counts here. */
    mayPay: (account) =>
      (requesterId === null || paysAs(account)) &&
      accountTypeAllowed(types[account.agent], account.auth),
  };
}
