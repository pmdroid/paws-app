import { join } from "node:path";
import * as db from "../../src/db";
import { runnerCheckout } from "../helpers";
import storedCandidate from "./mirrors-off-rulecheck";
import { STARTER, type Proof } from "./harness";
import { checksOf } from "../closeout-runner";

const TITLE = "This item reached its agent spend budget.";
const turns: number[] = [];
let commits = 0;

export default {
  covers: ["src/loop/spend-budget.ts", "src/loop/orchestrator.ts", "src/loop/link-ask.ts"],
  summary:
    "After a $60 first turn the fix asks and starts no agent; Keep going (+$60) runs the held fix and the item merges.",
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
          if (options.role === "implementer" && !options.prepareOnly && !checksOf(options)) {
            const [item] = await db.listWorkItems(store);
            const amount = turns.push(turns.length * 60) === 1 ? 60 : 0;
            await store.transaction((q) =>
              db.recordAgentUsageSteps(q, () => undefined, {
                ...{ runId: item!.currentRunId!, generation: 1, commandId: `turn-${turns.length}` },
                ...{
                  itemId: item!.id,
                  workspaceId: STARTER.workspaceId,
                  repository: null,
                  agent: "a",
                },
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
    await proof.store.transaction((q) =>
      db.updateSettingSectionsSteps(q, ["item_limits"], () => ({ item_limits: { spend_usd: 60 } })),
    );
    await proof.start();
    const asks = async () =>
      (await proof.questions()).filter((ask) => ask.body.includes(TITLE)).length;
    const asked = await proof.waitFor(
      "the spend question is asked",
      async () => (await asks()) > 0,
      120_000,
    );
    const question = (await proof.openQuestion())!;
    const ask = await db.getLinkAsk(proof.store, question.id);
    proof.expect(
      "the fix at $60 asks and starts no agent",
      asked &&
        turns.length === 1 &&
        (await proof.itemState()) === "awaiting_input" &&
        ask?.spend?.spentUsd === 60 &&
        ask.spend.held.reason === "findings",
    );
    await proof.decide("continue");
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
        (await asks()) === 1 &&
        (await db.fixRounds(proof.store, question.itemId)) === 1 &&
        (await db.getLinkAsk(proof.store, question.id))?.spend?.grantedUsd === 60,
    );
    proof.expect("the item is merged", merged && (await proof.itemState()) === "merged");
  },
} satisfies Proof;
