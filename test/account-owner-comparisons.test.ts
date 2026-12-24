import { expect, test } from "bun:test";

const ROOT = `${import.meta.dir}/../src/`;
const OWNER = String.raw`(?:\b\w+(?:\??\.|!\.))*owner(?:User)?Id\b`;
const EMPTY = String.raw`(?:null|undefined)\b`;
const COMPARISON = new RegExp(
  [
    String.raw`\b${OWNER}!?\)?\s*[!=]==(?!\s*${EMPTY})`,
    String.raw`(?<!${EMPTY})\s[!=]==\s*\(?${OWNER}`,
    String.raw`\b(?:eq|ne)\(\s*${OWNER}\s*,`,
    String.raw`\b(?:eq|ne)\([^(),]+,\s*${OWNER}!?\s*,?\s*\)`,
  ].join("|"),
  "g",
);

/* Why: "Who pays, and where may it run?" has one answer, in src/db/work-account-policy.ts. The files below ask something else: whether a person may see or change something, or who gets the credit and the notice. */
const NOT_BILLING: Record<string, { count: number; why: string }> = {
  "account-management/http.ts": { count: 1, why: "permission: a member edits their own accounts" },
  "agent-sessions/store.ts": { count: 1, why: "permission: a runner reads its owner's sessions" },
  "db/agent-account-overview.ts": {
    count: 2,
    why: "permission: a member lists and orders their own accounts",
  },
  "db/agent-accounts.ts": {
    count: 6,
    why: "permission: labels and bindings stay within one member; signedInAgentAccounts filters by the payer it is given",
  },
  "db/agent-models.ts": {
    count: 3,
    why: "permission: a member's model list, and membership joins",
  },
  "db/agent-usage.ts": { count: 1, why: "credit: names in the cost report" },
  "db/infra-costs.ts": { count: 1, why: "credit: names in the cost report" },
  "db/intake.ts": { count: 1, why: "credit: the requester's name on published work" },
  "db/item-reconciliation.ts": { count: 1, why: "credit: the requester's identity" },
  "db/item-workspace.ts": { count: 1, why: "credit: the requester's workspace" },
  "db/needs-input.ts": { count: 2, why: "credit: the requester's questions and results" },
  "db/reads.ts": { count: 1, why: "credit: the requester's name in lists" },
  "db/runner-backend-reads.ts": { count: 1, why: "permission: the runner owner is still a member" },
  "db/runner-control-reads.ts": { count: 1, why: "permission: the runner owner is still a member" },
  "db/runner-eligibility.ts": { count: 1, why: "credit: a member's own usage" },
  "db/runner-health-reads.ts": { count: 1, why: "permission: the runner owner is still a member" },
  "db/runner-setup-hold.ts": { count: 1, why: "credit: whose waiting work to check" },
  "db/runners.ts": { count: 7, why: "permission: the runner owner's membership, teams and name" },
  "db/setup-facts.ts": {
    count: 3,
    why: "credit: a member's own work and runner; the account check compares with the payer from the rule",
  },
  "db/storage-snapshots.ts": { count: 1, why: "permission: the runner owner is still a member" },
  "db/workspace-revocation.ts": {
    count: 4,
    why: "permission: what a removed member leaves behind",
  },
  "member-vm/job.ts": { count: 1, why: "permission: a member VM belongs to its member" },
  "runner-control/control.ts": { count: 1, why: "permission: a member manages their own runners" },
  "runner-placement/browser.ts": { count: 1, why: "permission: who may change a machine" },
  "vm-hosts/http.ts": { count: 1, why: "permission: who may change a machine" },
};

const ownerComparisons = (source: string) => source.match(COMPARISON)?.length ?? 0;

test("only the account rule decides who pays by comparing owners", async () => {
  const found: Record<string, number> = {};
  for await (const file of new Bun.Glob("**/*.ts").scan(ROOT)) {
    if (file.endsWith(".test.ts") || file.startsWith("dashboard/src/client/")) continue;
    if (file === "db/work-account-policy.ts") continue;
    const count = ownerComparisons(await Bun.file(ROOT + file).text());
    if (count > 0) found[file] = count;
  }
  expect(found).toEqual(
    Object.fromEntries(Object.entries(NOT_BILLING).map(([file, { count }]) => [file, count])),
  );
});

test("a stray owner comparison is found", () => {
  for (const line of [
    "if (runner.ownerUserId === requester.id) use(runner);",
    "accounts.filter((account) => userId !== account.ownerUserId);",
    "and(eq(a.ownerUserId, userId))",
    "eq(\n  scope.userId,\n  r.ownerUserId,\n)",
    "runner.ownerId === scope.userId",
  ])
    expect(ownerComparisons(line)).toBe(1);
  for (const line of [
    "if (ownerUserId === null) return;",
    "ownerUserId === undefined ? undefined : filter",
    "{ ownerUserId: payer.ownerUserId }",
  ])
    expect(ownerComparisons(line)).toBe(0);
});
