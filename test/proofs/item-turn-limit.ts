import { join } from "node:path";
import * as db from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { seed } from "../pglite-fixtures";
import { runnerCheckout } from "../helpers";
import storedCandidate from "./mirrors-off-rulecheck";
import { ACME, type Proof } from "./harness";

const LEAD = { id: "lead", linearUserId: "acme-user", name: "Lea", email: "lea@example.test" };
const TITLE = "This item reached its agent turn limit.";
let turns = 0;
let commits = 0;

export default {
  covers: ["src/loop/spend-budget.ts", "src/questions/link-ask.ts"],
  summary:
    "With limits.item_turns: 1, a recovery after the first turn asks in Linear and starts no command; Keep going (+1 turn) runs one more turn and the item merges.",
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
          if (options.role === "implementer" && !options.prepareOnly && !options.checksCommand) {
            const [item] = await db.listWorkItems(store);
            await store.transaction((q) =>
              db.recordAgentUsageSteps(q, () => undefined, {
                ...{ runId: item!.currentRunId!, generation: 1, commandId: `turn-${++turns}` },
                ...{ itemId: item!.id, workspaceId: "workspace", repository: null, agent: "a" },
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
    await seed(proof.store, (q) => q.orm.insert(q.t.workspaceUser).values(LEAD));
    // The workspace turns the limit on (unless a caller saved one); the repository's paws.yaml
    // sets its value.
    await proof.store.transaction((q) =>
      db.updateSettingSectionsSteps(q, ["item_limits"], (stored) => ({
        item_limits: stored["item_limits"] ?? { turns: 15 },
      })),
    );
    await proof.delegate();
    await db.syncWorkspaceMember(proof.store, {
      ...{ workspaceId: "workspace", userId: "lead", active: true, role: "member" },
      ...{ teamIds: ["team"], now: Date.now() },
    });
    await seed(proof.store, (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "acme-user" }));
    const asks = () => proof.linear.questions.filter((ask) => ask.body.includes(TITLE)).length;
    const asked = await proof.waitFor("the turn question is asked", () => asks() > 0, 120_000);
    const question = (await findOpenQuestion(proof.store, ACME.sessionId))!;
    const ask = await db.getLinkAsk(proof.store, question.id);
    proof.expect(
      "a recovery after one turn asks in Linear, names the turns, and starts no command",
      asked &&
        turns === 1 &&
        (await proof.itemState()) === "awaiting_input" &&
        ask?.spend?.turns?.count === 1 &&
        ask.detail.startsWith("It had 1 agent turn; the limit is 1."),
    );
    await proof.answerInLinear("Keep going (+1 turn)");
    const merged = await proof.waitFor(
      "the item is merged",
      async () => ["merged", "failed", "cancelled"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect(
      "Keep going runs one more turn under the new limit of 2 and asks nothing more",
      turns === 2 &&
        asks() === 1 &&
        (await db.getLinkAsk(proof.store, question.id))?.spend?.turns?.granted === 1,
    );
    proof.expect("the item is merged", merged && (await proof.itemState()) === "merged");
  },
} satisfies Proof;
