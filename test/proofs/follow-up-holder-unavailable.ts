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
    await proof.delegate();
    await proof.waitFor(
      "the original turn reaches merge queue",
      async () => (await proof.itemState()) === "merge_queue",
    );
    const [item] = await listWorkItemsByStates(proof.store, ["merge_queue"]);
    const sessionId = item!.sessionKey!;
    await proof.answerInLinear(reply);
    proof.expect(
      "the item stays in merge queue during grace",
      (await proof.itemState()) === "merge_queue",
    );
    lane = "closed";
    const delivered = await proof.waitFor(
      "the reply reaches a normal turn",
      async () => (await listPendingLinearTurns(proof.store, sessionId)).length === 0,
    );
    proof.expect(
      "one work turn receives the reply",
      delivered && proof.launches.filter((launch) => launch.prompt.includes(reply)).length === 1,
    );
  },
} satisfies Proof;
