import { listPendingLinearTurns, listWorkItemsByStates } from "../../src/db";
import type { Proof } from "./harness";
import mainMoved from "./main-moved";

let lane: "full" | "closed" = "full";
const reply = "Also count the widgets per shelf.";
export default {
  ...mainMoved,
  covers: ["src/loop/linear-comments.ts", "src/runner-backend/conversation.ts"],
  summary: "A follow-up waits while the session holder is unavailable, then reaches a normal turn.",
  conversations: async () => ({
    lane: async () => lane,
    startSteps: () => {
      throw new Error("The holder cannot take the reply");
    },
    open: async () => [],
    finishSteps: function* () {},
  }),
  async run(proof) {
    lane = "full";
    await proof.delegate();
    await proof.waitFor(
      "the original turn reaches merge queue",
      async () => (await proof.itemState()) === "merge_queue",
    );
    const [item] = await listWorkItemsByStates(proof.store, ["merge_queue"]);
    await proof.answerInLinear(reply);
    proof.expect("no restart during grace", (await proof.itemState()) === "merge_queue");
    lane = "closed";
    const delivered = await proof.waitFor(
      "the reply reaches a normal turn",
      async () => !(await listPendingLinearTurns(proof.store, item!.sessionKey!)).length,
    );
    const occurrences =
      proof.launches
        .map(({ prompt }) => prompt)
        .join("\n")
        .split(reply).length - 1;
    proof.expect("one work turn receives one copy of the reply", delivered && occurrences === 1);
  },
} satisfies Proof;
