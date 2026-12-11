import { runAgent } from "../../src/acp";
import { SavedWorkNotOnBranch } from "../../src/core";
import { applyWorkItemEvent, getRun, getWorkItem, saveCheckpoint } from "../../src/db";
import { cloneRunnerPg } from "../e2e-harness";
import { widgetAgent } from "./fixtures/widget-agent";
import { type Proof } from "./harness";

const WIP = "a".repeat(40);
const TIP = "b".repeat(40);
let starts = 0;

export default {
  covers: [
    "src/loop/orchestrator.ts",
    "src/loop/closeout-recovery.ts",
    "src/loop/question-effects.ts",
    "src/runner-backend/index.ts",
  ],
  summary:
    "The runner finds the item's branch at a tip Paws didn't push, without the saved work. Paws asks once with Continue from the branch tip or Stop instead of retrying until the start times out, and the answer restarts the item into an agent turn.",
  remoteExecution: (db) => ({
    dispatchOnAssignment: true,
    agentForSession: () => runAgent,
    agentForItem: () =>
      cloneRunnerPg(
        { owner: "acme", repo: "widgets" },
        async (input) => {
          if (!input.prepareOnly) {
            const run = await getRun(db, input.runId);
            if (!run) throw new Error("Missing agent run");
            const checkpoint = (await getWorkItem(db, run.itemId))?.checkpoint;
            if (!checkpoint?.restartFrom) {
              starts++;
              await saveCheckpoint(db, run.itemId, { phase: "running", wipCommit: WIP });
              throw new SavedWorkNotOnBranch("paws/acme-7", WIP, TIP);
            }
            await applyWorkItemEvent(db, run.itemId, "dispatched");
          }
          return runAgent(input);
        },
        db,
      ),
  }),
  agent: widgetAgent,
  async run(proof) {
    await proof.delegate();
    await proof.waitFor(
      "Paws asks how to continue",
      async () =>
        (await proof.itemState()) === "awaiting_input" && proof.linear.questions.length > 0,
      60_000,
    );
    await proof.waitFor("queued Linear activity is delivered", () => false, 1_000);
    proof.expect(
      "one question offers Continue from the branch tip and Stop",
      proof.linear.questions.length === 1 &&
        JSON.stringify(proof.linear.questions[0]!.options) ===
          JSON.stringify(["Continue from the branch tip", "Stop"]),
      proof.linear.questions,
    );
    proof.expect("the start was not retried", starts === 1, { starts });
    await proof.answerInLinear("Continue from the branch tip");
    const turned = await proof.waitFor(
      "the item is dispatched and its turn ends",
      async () => (await proof.transitions()).some((row) => row.event === "turn_ended"),
      120_000,
    );
    const transitions = await proof.transitions();
    proof.expect(
      "the answer restarts the item, an implement turn runs and the start never timed out",
      turned &&
        transitions
          .map((row) => row.event)
          .join(",")
          .startsWith("restart,dispatched,turn_ended") &&
        proof.launches.some((launch) => launch.purpose === "implement") &&
        !transitions.some((row) => row.event === "start_timed_out"),
      { transitions, launches: proof.launches.map((launch) => launch.purpose) },
    );
  },
} satisfies Proof;
