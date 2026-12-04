import { createCloseoutGate } from "../../src/closeout";
import { join } from "node:path";
import { ACME_B, type Proof, type ProofContext } from "./harness";

let context: ProofContext;
let changes = 0;
const policy = (revision: number) => `specVersion: "0.1"
setup:
  - {id: setup, exec: ["${revision === 3 ? "false" : "true"}"], timeoutSeconds: ${10 + revision}}
`;

export default {
  covers: ["src/closeout-spec/evaluate/evaluate.ts", "test/proofs/closeout-policy-changed.ts"],
  summary: "Each changed policy triggers one retry. A failing setup still asks for help.",
  policy: policy(0),
  secondIssue: true,
  agent: ({ worktree, purpose }) =>
    purpose === "implement"
      ? [
          { type: "fs_write", path: join(worktree, "widgets.txt"), content: `${changes}\n` },
          { type: "terminal", command: "git", args: ["add", "widgets.txt"], cwd: worktree },
          { type: "terminal", command: "git", args: ["commit", "-qm", "Count"], cwd: worktree },
        ]
      : [],
  closeoutGate(options) {
    const gate = createCloseoutGate(options);
    return {
      ...gate,
      async run(input) {
        const checked = await gate.run(input);
        if (checked.decision !== "accepted" || changes === 3) return checked;
        if (changes === 2 && input.taskLabel !== ACME_B.identifier) return checked;
        await context.pushToMain(".agents/closeout.yaml", policy(++changes), `Policy ${changes}`);
        return gate.decide(input);
      },
    };
  },
  async run(proof) {
    context = proof;
    await proof.delegate();
    const merged = await proof.waitFor("merge", async () => (await proof.itemState()) === "merged");
    const retries = async () =>
      (await proof.transitions()).filter(({ event }) => event === "reverify_requested");
    proof.expect("merge after two retries", merged && (await retries()).length === 2);
    proof.expect("no questions before merge", proof.linear.questions.length === 0);
    await proof.delegate(ACME_B);
    await proof.waitFor("question", async () => proof.linear.questions.length === 1);
    const asksAboutSetup = !!proof.linear.questions[0]?.body.includes("setup");
    proof.expect("one retry before question", (await retries()).length === 3 && asksAboutSetup);
  },
} satisfies Proof;
