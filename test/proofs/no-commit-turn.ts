import { createCloseoutGate } from "../../src/closeout";
import { ACME, type Proof } from "./harness";

const gates: string[] = [];

export default {
  covers: [
    "src/closeout/**",
    "src/db/items.ts",
    "src/loop/nothing-to-publish.ts",
    "src/loop/orchestrator.ts",
    "src/loop/turn-passes.ts",
    "src/runner-worker/**",
    "src/runner-backend/**",
  ],
  summary:
    "An agent turn that changes no file and makes no commit runs no Closeout; Paws asks the nothing-to-publish question, and the answer completes the item without a pull request.",
  closeoutGate: (options) => {
    const gate = createCloseoutGate(options);
    return {
      run: (request) => {
        gates.push(`run ${request.headSha}`);
        return gate.run(request);
      },
      decide: (request) => {
        gates.push(`decide ${request.headSha}`);
        return gate.decide(request);
      },
    };
  },
  agent: () => [
    {
      type: "update",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "Widgets are already counted per shelf; nothing to change.",
        },
      },
    },
  ],
  async run(proof) {
    await proof.delegate();
    const asked = await proof.waitFor(
      "Paws asks about the empty branch",
      async () => (await proof.itemState()) === "awaiting_input",
      120_000,
    );
    const branch = await proof.itemBranch();
    const question = proof.linear.questions.at(-1);
    proof.expect(
      "the question names the branch and offers both choices",
      asked &&
        question !== undefined &&
        question.body.includes(`\`${branch}\` has no commits ahead of main`) &&
        JSON.stringify(question.options) ===
          JSON.stringify(["Complete without a pull request", "Send back to the agent"]),
      question,
    );
    proof.expect(
      "the implementer turn ran",
      proof.launches.some((launch) => launch.purpose === "implement"),
      proof.launches.map((launch) => launch.purpose),
    );
    proof.expect("Closeout never ran", gates.length === 0, gates);
    await proof.answerInLinear("Complete without a pull request");
    const done = await proof.waitFor(
      "the item completes",
      async () => (await proof.itemState()) === "completed",
    );
    await proof.waitFor("queued Linear activity is delivered", () => false, 1_000);
    const transitions = await proof.transitions();
    proof.expect(
      "the item completed without a pull request",
      done &&
        transitions.at(-1)?.event === "answer_completed" &&
        !transitions.some((row) => row.event === "closeout_accepted") &&
        proof.github.opened.length === 0,
      transitions,
    );
    proof.expect(
      "the issue moved to completed",
      proof.linear.issueStateTypes.get(ACME.issueId) === "completed",
      proof.linear.issueStateTypes.get(ACME.issueId),
    );
  },
} satisfies Proof;
