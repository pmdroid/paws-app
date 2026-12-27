import mainMoved from "./main-moved";
import type { Proof } from "./harness";

const MESSAGE = "Also count the widgets per shelf.";
const delivered: { itemId: string; body: string }[] = [];

export default {
  covers: ["src/session-controls/**", "src/execution-controls/**", "src/loop/orchestrator.ts"],
  summary:
    "A message sent from the Paws session page during a turn reaches the running agent once without ending its turn, and Stop pressed on the session page stops the work.",
  ciPending: true,
  remoteFollowUp: async (itemId, body) => {
    delivered.push({ itemId, body });
    return true;
  },
  agent: (input) => (input.purpose === "implement" ? [{ type: "hang" }] : mainMoved.agent(input)),
  async run(proof) {
    const { id } = await proof.start();
    const controlled = (async () => {
      while (proof.launches.length === 0) await Bun.sleep(20);
      proof.expect("the item starts running", (await proof.itemState()) === "running");
      const sent = await proof.sendFromPaws(MESSAGE);
      proof.expect("the message from Paws is accepted", sent === "sent", sent);
      proof.expect(
        "the running agent receives the message once and its turn goes on",
        Bun.deepEquals(delivered, [{ itemId: id, body: MESSAGE }]) &&
          proof.launches.length === 1 &&
          (await proof.itemState()) === "running",
        { delivered, launches: proof.launches.length, state: await proof.itemState() },
      );
      proof.expect("Stop on the session page is applied", await proof.stopFromPaws());
    })();
    const stopped = await proof.waitFor(
      "the stop is applied",
      async () => ["paused", "cancelled"].includes((await proof.itemState()) ?? ""),
      15_000,
    );
    await controlled;
    await proof.flushPosts();
    proof.expect("Stop from Paws stops the work", stopped, await proof.itemState());
    proof.expect(
      "the session says the work was stopped from Paws",
      (await proof.posts()).some((update) => update.body?.startsWith("Stopped from Paws.")),
      (await proof.posts()).map((update) => update.body),
    );
    proof.expect(
      "nothing merges",
      !proof.github.calls.some((call) => call.method === "PUT"),
      proof.github.calls.filter((call) => call.method === "PUT"),
    );
  },
} satisfies Proof;
