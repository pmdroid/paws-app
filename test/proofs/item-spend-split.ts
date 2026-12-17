import { join } from "node:path";
import * as db from "../../src/db";
import type { OrchestratorOptions } from "../../src/loop";
import { findOpenQuestion } from "../../src/questions";
import { seed } from "../pglite-fixtures";
import { runnerCheckout } from "../helpers";
import storedCandidate from "./mirrors-off-rulecheck";
import { ACME, type Proof } from "./harness";

const LEAD = { id: "lead", linearUserId: "acme-user", name: "Lea", email: "lea@example.test" };
type Remote = NonNullable<OrchestratorOptions["remoteExecution"]>;
const TITLE = "This item reached its agent spend budget.";
const turns: string[] = [];
let stagingFailures = 0;

export default {
  covers: [
    "src/loop/spend-budget.ts",
    "src/loop/link-ask.ts",
    "src/loop/linear-link-ask.ts",
    "src/questions/link-ask.ts",
  ],
  summary:
    "After a $60 first turn the fix asks in Linear with Split the issue; Split survives a staging failure, runs one split turn past the budget, and the next turn asks again.",
  restoreCandidateCommits: true,
  files: { "widgets.txt": "round 0\n", ".agents/paws.yaml": "version: 1\n" },
  policy: `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 5
  scope: task
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["sh", "-c", "grep -qx 'round 2' widgets.txt"]
    timeoutSeconds: 10
`,
  remoteExecution: (store) => {
    const base = storedCandidate.remoteExecution!(store)!;
    return {
      ...base,
      agentForItem:
        (...[, onDispatch]: Parameters<Remote["agentForItem"]>) =>
        async (options) => {
          if (options.role === "implementer" && !options.prepareOnly && !options.checksCommand) {
            const split = options.prompt.includes("call propose_split");
            if (split && stagingFailures++ === 0) throw new Error("input staging failed");
            await store.transaction((q) => onDispatch!(q, options.runId!, "agentbox"));
            const [item] = await db.listWorkItems(store);
            const amount = turns.push(split ? "split" : "turn") === 1 ? 60 : 0;
            await store.transaction((q) =>
              db.recordAgentUsageSteps(q, () => undefined, {
                ...{ runId: item!.currentRunId!, generation: 1, commandId: `turn-${turns.length}` },
                ...{ itemId: item!.id, workspaceId: "workspace", repository: null, agent: "a" },
                ...{ model: null, accountId: null, observedAt: Date.now() },
                usage: { cost: { amount, currency: "USD" } },
              }),
            );
          }
          return base.agentForItem()(options);
        },
    };
  },
  agent: (input) => {
    if (input.purpose !== "implement") return [];
    const cwd = runnerCheckout(process.env.PAWS_HOME!, input.itemId);
    return [
      { type: "fs_write", path: join(cwd, "widgets.txt"), content: "round 1\n" },
      {
        type: "terminal",
        command: "git",
        args: ["-c", "user.name=A", "-c", "user.email=a@acme.test", "commit", "-qam", "Count"],
        cwd,
      },
    ];
  },
  async run(proof) {
    await seed(proof.store, (q) => q.orm.insert(q.t.workspaceUser).values(LEAD));
    await proof.store.transaction((q) =>
      db.updateSettingSectionsSteps(q, ["experimental"], () => ({
        experimental: { item_spend_budget: true },
      })),
    );
    await proof.delegate();
    await db.syncWorkspaceMember(proof.store, {
      ...{ workspaceId: "workspace", userId: "lead", active: true, role: "member" },
      ...{ teamIds: ["team"], now: Date.now() },
    });
    await seed(proof.store, (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "acme-user" }));
    const asks = () => proof.linear.questions.filter((ask) => ask.body.includes(TITLE));
    await proof.waitFor("the spend question is asked", () => asks().length > 0, 120_000);
    const question = (await findOpenQuestion(proof.store, ACME.sessionId))!;
    proof.expect(
      "the spend question offers Split the issue",
      question.options.includes("Split the issue") && turns.length === 1,
      question.options,
    );
    await proof.answerInLinear("Split the issue");
    const again = await proof.waitFor(
      "a later turn past the budget asks again",
      () => asks().length > 1,
      120_000,
    );
    const ask = await db.getLinkAsk(proof.store, question.id);
    proof.expect(
      "Split survives the staging failure and runs one split turn past the budget",
      stagingFailures === 2 &&
        turns.filter((turn) => turn === "split").length === 1 &&
        ask?.decision === "split" &&
        typeof ask.spend?.splitStartedAt === "number",
      { turns, stagingFailures, spend: ask?.spend },
    );
    proof.expect(
      "the next turn past the budget asks again and starts no agent",
      again && turns.length === 2 && (await proof.itemState()) === "awaiting_input",
      { turns, state: await proof.itemState() },
    );
  },
} satisfies Proof;
