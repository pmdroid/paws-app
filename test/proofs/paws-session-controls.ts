import { waitFor } from "../wait-for";
import mainMoved from "./main-moved";
import type { Proof } from "./harness";

let turns = 0;

export default {
  covers: ["src/session-controls/**", "src/execution-controls/**", "src/loop/orchestrator.ts"],
  summary:
    "A message sent from the Paws session page during a turn reaches the agent the way a Linear prompt does, Stop pressed on the session page stops the work the way Stop in Linear does, and Start fresh begins the stopped work again without its earlier conversation.",
  ciPending: true,
  agent(input) {
    if (input.purpose === "implement" && turns++ === 0) return [{ type: "hang" }];
    return mainMoved.agent(input);
  },
  async run(proof) {
    await proof.delegate();
    const delivery = (async () => {
      await waitFor(() => proof.launches.length > 0, {
        timeoutMs: 120_000,
        what: "first turn launch",
      });
      proof.expect("the item starts running", (await proof.itemState()) === "running");
      proof.expect(
        "the message from Paws is accepted",
        (await proof.sendFromPaws("Also count the widgets per shelf.")) === "sent",
      );
    })();
    const [continued] = await Promise.all([
      proof.waitFor(
        "the follow-up turn reaches the merge queue",
        async () => (await proof.itemState()) === "merge_queue",
        120_000,
      ),
      delivery,
    ]);
    proof.expect(
      "the next turn receives the message from Paws",
      continued &&
        proof.launches
          .slice(1)
          .some((launch) => launch.prompt.includes("Also count the widgets per shelf.")),
      proof.launches.length,
    );
    proof.expect(
      "no turn fails the item",
      !(await proof.transitions()).some((row) => row.to === "failed"),
      await proof.transitions(),
    );
    proof.expect("Stop on the session page is applied", await proof.stopFromPaws());
    const stopped = await proof.waitFor(
      "the stop is applied",
      async () => ["paused", "cancelled"].includes((await proof.itemState()) ?? ""),
      15_000,
    );
    await proof.flushLinear();
    proof.expect("Stop from Paws stops the work", stopped, await proof.itemState());
    proof.expect(
      "the Linear session says the work was stopped from Paws",
      proof.linear.progress.some((update) => update.body?.startsWith("Stopped from Paws.")),
      proof.linear.progress.map((update) => update.body),
    );
    const before = proof.launches.length;
    proof.expect(
      "Start fresh on the stopped work is accepted",
      (await proof.sendFromPaws("Start over and count shelves too.", { startFresh: true })) ===
        "sent",
    );
    const restarted = await proof.waitFor(
      "the fresh start runs a new turn",
      () => proof.launches.length > before,
      60_000,
    );
    proof.expect(
      "the fresh start gets the message without the earlier conversation",
      restarted &&
        proof.launches
          .slice(before)
          .some(
            (launch) =>
              launch.prompt.includes("Start over and count shelves too.") &&
              !launch.prompt.includes("Also count the widgets per shelf."),
          ),
      proof.launches.slice(before).map((launch) => launch.prompt.slice(0, 400)),
    );
    proof.expect(
      "nothing merges",
      !proof.github.calls.some((call) => call.method === "PUT"),
      proof.github.calls.filter((call) => call.method === "PUT"),
    );
  },
} satisfies Proof;
