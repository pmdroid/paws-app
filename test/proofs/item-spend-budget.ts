import { join } from "node:path";
import * as db from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { seed } from "../pglite-fixtures";
import { runnerCheckout } from "../helpers";
import storedCandidate from "./mirrors-off-rulecheck";
import { ACME, type Proof } from "./harness";

const LEAD = { id: "lead", linearUserId: "acme-user", name: "Lea", email: "lea@example.test" };
const TITLE = "This item reached its agent spend budget.";
const turns: number[] = [];
let commits = 0;

export default {
  covers: ["src/loop/spend-budget.ts", "src/loop/orchestrator.ts", "src/loop/link-ask.ts"],
  summary:
    "After a $60 first turn the fix asks in Linear and starts no agent; Keep going (+$60) runs the held fix and the item merges.",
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
        (...args: Parameters<typeof base.agentForItem>) =>
        async (options) => {
          if (options.role === "implementer" && !options.prepareOnly && !options.checksCommand) {
            const [item] = await db.listWorkItems(store);
            const amount = turns.push(turns.length * 60) === 1 ? 60 : 0;
            await store.transaction((q) =>
              db.recordAgentUsageSteps(q, () => undefined, {
                ...{ runId: item!.currentRunId!, generation: 1, commandId: `turn-${turns.length}` },
                ...{ itemId: item!.id, workspaceId: "workspace", repository: null, agent: "a" },
                ...{ model: null, accountId: null, observedAt: Date.now() },
                usage: { cost: { amount, currency: "USD" } },
              }),
            );
          }
          return base.agentForItem(...args)(options);
        },
    };
  },
  agent: (input) => {
    if (!["implement", "fix"].includes(input.purpose)) return [];
    const cwd = runnerCheckout(process.env.PAWS_HOME!, input.itemId);
    return [
      { type: "fs_write", path: join(cwd, "widgets.txt"), content: `round ${++commits}\n` },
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
    const asks = () => proof.linear.questions.filter((ask) => ask.body.includes(TITLE)).length;
    const asked = await proof.waitFor("the spend question is asked", () => asks() > 0, 120_000);
    const question = (await findOpenQuestion(proof.store, ACME.sessionId))!;
    const ask = await db.getLinkAsk(proof.store, question.id);
    proof.expect(
      "the fix at $60 asks in Linear and starts no agent",
      asked &&
        turns.length === 1 &&
        (await proof.itemState()) === "awaiting_input" &&
        ask?.spend?.spentUsd === 60 &&
        ask.spend.held.reason === "findings",
    );
    await proof.answerInLinear("Keep going (+$60)");
    const merged = await proof.waitFor(
      "the item is merged",
      async () => ["merged", "failed", "cancelled"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect(
      "Keep going runs the held fix at $60, under the new $120 budget, and asks nothing more",
      turns.length === 2 &&
        turns[1] === 60 &&
        proof.launches.at(-1)?.purpose === "fix" &&
        asks() === 1 &&
        (await db.fixRounds(proof.store, question.itemId)) === 1 &&
        (await db.getLinkAsk(proof.store, question.id))?.spend?.grantedUsd === 60,
    );
    proof.expect("the item is merged", merged && (await proof.itemState()) === "merged");
  },
} satisfies Proof;
