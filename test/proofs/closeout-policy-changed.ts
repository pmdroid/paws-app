import { createCloseoutGate } from "../../src/closeout";
import { join } from "node:path";
import { ACME_B, type Proof, type ProofContext } from "./harness";

let context: ProofContext;
let changes = 0;
const setup = (revision: number) => `version: 1
setup:
  - { id: setup, run: "${revision === 3 ? "false" : "true"}", timeout: ${10 + revision}s }
`;

export default {
  covers: ["src/closeout-spec/evaluate/evaluate.ts", "test/proofs/closeout-policy-changed.ts"],
  summary:
    "Each change to setup in paws.yaml triggers one retry. A failing setup still asks for help.",
  policy: 'specVersion: "0.1"\n',
  files: { ".agents/paws.yaml": setup(0) },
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
        await context.pushToMain(".agents/paws.yaml", setup(++changes), `Setup ${changes}`);
        return gate.decide(input);
      },
    };
  },
  async run(proof) {
    context = proof;
    await proof.start();
    const merged = await proof.waitFor("merge", async () => (await proof.itemState()) === "merged");
    const retries = async () =>
      (await proof.transitions()).filter(({ event }) => event === "reverify_requested");
    proof.expect("merge after two retries", merged && (await retries()).length === 2);
    proof.expect("no questions before merge", (await proof.questions()).length === 0);
    await proof.start(ACME_B);
    await proof.waitFor("question", async () => (await proof.questions()).length === 1);
    const asksAboutSetup = !!(await proof.questions())[0]?.body.includes("setup");
    proof.expect("one retry before question", (await retries()).length === 3 && asksAboutSetup);
  },
} satisfies Proof;
