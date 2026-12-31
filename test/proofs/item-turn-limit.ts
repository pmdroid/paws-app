import { join } from "node:path";
import * as db from "../../src/db";
import { runnerCheckout } from "../helpers";
import storedCandidate from "./mirrors-off-rulecheck";
import { STARTER, type Proof } from "./harness";
import { checksOf } from "../closeout-runner";

const TITLE = "This item reached its agent turn limit.";
let turns = 0;
let commits = 0;

export default {
  covers: ["src/loop/spend-budget.ts", "src/questions/link-ask.ts"],
  summary:
    "With limits.item_turns: 1, a recovery after the first turn asks and starts no command; Keep going (+1 turn) runs one more turn and the item merges.",
  restoreCandidateCommits: true,
  files: {
    "widgets.txt": "round 0\n",
    ".agents/paws.yaml": "version: 1\nlimits:\n  item_turns: 1\n",
  },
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
            await store.transaction((q) =>
              db.recordAgentUsageSteps(q, () => undefined, {
                ...{ runId: item!.currentRunId!, generation: 1, commandId: `turn-${++turns}` },
                ...{
                  itemId: item!.id,
                  workspaceId: STARTER.workspaceId,
                  repository: null,
                  agent: "a",
                },
                ...{ model: null, accountId: null, observedAt: Date.now() },
              }),
            );
          }
          const result = await base.agentForItem(...args)(options);
          if (turns === 1) await options.beforeRecovery?.();
          return result;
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
      db.updateSettingSectionsSteps(q, ["item_limits"], (stored) => ({
        item_limits: stored["item_limits"] ?? { turns: 15 },
      })),
    );
    await proof.start();
    const asks = async () =>
      (await proof.questions()).filter((ask) => ask.body.includes(TITLE)).length;
    const asked = await proof.waitFor(
      "the turn question is asked",
      async () => (await asks()) > 0,
      120_000,
    );
    const question = (await proof.openQuestion())!;
    const ask = await db.getLinkAsk(proof.store, question.id);
    proof.expect(
      "a recovery after one turn asks, names the turns, and starts no command",
      asked &&
        turns === 1 &&
        (await proof.itemState()) === "awaiting_input" &&
        ask?.spend?.turns?.count === 1 &&
        ask.detail.startsWith("It had 1 agent turn; the limit is 1."),
    );
    await proof.decide("continue");
    const merged = await proof.waitFor(
      "the item is merged",
      async () => ["merged", "failed", "cancelled"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect(
      "Keep going runs one more turn under the new limit of 2 and asks nothing more",
      turns === 2 &&
        (await asks()) === 1 &&
        (await db.getLinkAsk(proof.store, question.id))?.spend?.turns?.granted === 1,
    );
    proof.expect("the item is merged", merged && (await proof.itemState()) === "merged");
  },
} satisfies Proof;
