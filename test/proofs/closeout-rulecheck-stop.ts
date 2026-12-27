import { createCloseoutGate } from "../../src/closeout";
import fixRound from "./closeout-fix-round";
import type { Proof } from "./harness";

export default {
  ...fixRound,
  covers: ["src/loop/closeout-help.ts", "src/loop/question-effects.ts"],
  summary:
    "An unjudged Rulecheck result in Fail mode asks a question. A Stop answer ends the item.",
  closeoutGate: (options) =>
    createCloseoutGate({
      ...options,
      rulecheck: {
        mode: "enforce",
        outcome: "unjudged",
        findings: [],
        version: null,
        stderrTail: "",
      },
    }),
  async run(proof) {
    await proof.start();
    const asked = await proof.waitFor("Rulecheck asks for a decision", async () =>
      (await proof.questions()).some(({ body }) => body.includes("rulecheck: 0 findings (fail)")),
    );
    if (asked) await proof.answer("Stop");
    const stopped =
      asked &&
      (await proof.waitFor("the item stops", async () =>
        (await proof.transitions()).some(
          ({ event, to }) => event === "answer_stopped" && to === "failed",
        ),
      ));
    proof.expect(
      "Stop ends the item without another turn or pull request",
      stopped &&
        (await proof.questions()).length === 1 &&
        proof.launches.length === 1 &&
        proof.github.opened.length === 0,
    );
  },
} satisfies Proof;
