import { runAgent } from "../../src/acp";
import { applyWorkItemEvent, getRun, listWorkItems } from "../../src/db";
import { cloneRunnerPg } from "../e2e-harness";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { seedTestWorkspace } from "../start-work";
import { STARTER, type Proof } from "./harness";

const QUESTION = "Should the count include archived widgets?";
let turns = 0;

export default {
  covers: ["src/loop/orchestrator.ts", "src/execution-controls/index.ts"],
  summary:
    "Failed work that a person retries restarts on the same run and opens its agent's question after dispatch.",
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
            await applyWorkItemEvent(db, run.itemId, "dispatched");
          }
          return runAgent(input);
        },
        db,
      ),
  }),
  agent: () =>
    turns++ === 0
      ? [{ type: "end", stopReason: "refusal" }]
      : [{ type: "ask_team", question: QUESTION }],
  async run(proof) {
    await seedTestWorkspace(proof.store, [
      { owner: "acme", repo: "widgets", remoteUrl: proof.origin },
    ]);
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: STARTER,
        idempotencyKey: "question-after-restart",
        title: "Count the widgets",
        brief: "Count the widgets in widgets.txt.",
        repository: "acme/widgets",
        mode: "code",
      }),
    );
    if (!started.ok) throw new Error(`The work did not start: ${JSON.stringify(started)}`);
    await proof.dispatch();
    const failed = await proof.waitFor(
      "the first turn fails",
      async () => (await proof.itemState()) === "failed",
    );
    const [item] = await listWorkItems(proof.store);
    if (!failed || !item?.currentRunId) throw new Error("Expected a failed item with a run");

    // Why: Paws refuses the retry while it still puts the failed run away.
    const retried = await proof.waitFor("the starter's retry is taken", async () => {
      const current = await proof.item();
      if (current?.state !== "failed") return false;
      const outcome = await proof.executionControls().control({
        principal: STARTER,
        sessionIds: [],
        workItemId: current.id,
        action: "restart_failed",
        expected: { version: current.version },
      });
      return outcome === "applied";
    });
    proof.expect("Paws takes the starter's retry of the failed work", retried);
    await proof.waitFor(
      "the restarted turn opens its question",
      async () =>
        (await proof.itemState()) === "awaiting_input" &&
        (await proof.questions()).some(({ body }) => body.includes(QUESTION)),
      20_000,
    );

    const [current] = await listWorkItems(proof.store);
    const transitions = await proof.transitions();
    proof.expect(
      "restart reuses the failed run and dispatch advances the item's version",
      current?.currentRunId === item.currentRunId &&
        current.version > item.version &&
        transitions
          .slice(-3)
          .map(({ event }) => event)
          .join(",") === "restart,dispatched,blocking_question",
      { runId: current?.currentRunId, version: current?.version, transitions },
    );
    const question = await proof.openQuestion();
    proof.expect(
      "the item waits for the restarted agent's open question",
      current?.state === "awaiting_input" &&
        question?.body === QUESTION &&
        question.runId === item.currentRunId &&
        (await proof.questions()).some(({ body }) => body.includes(QUESTION)),
      { state: current?.state, question, posted: await proof.questions() },
    );
  },
} satisfies Proof;
