import { runAgent } from "../../src/acp";
import { applyWorkItemEvent, getRun, listWorkItems } from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { cloneRunnerPg } from "../e2e-harness";
import { ACME, type Proof } from "./harness";

const QUESTION = "Should the count include archived widgets?";
let turns = 0;

export default {
  covers: ["src/loop/orchestrator.ts"],
  summary: "A failed item restarts on the same run and opens its agent's question after dispatch.",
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
    await proof.delegate();
    const failed = await proof.waitFor(
      "the first turn fails",
      async () => (await proof.itemState()) === "failed",
    );
    const [item] = await listWorkItems(proof.store);
    if (!failed || !item?.currentRunId) throw new Error("Expected a failed item with a run");

    await proof.answerInLinear("Try again.");
    await proof.waitFor(
      "the restarted turn opens its question in Linear",
      async () =>
        (await proof.itemState()) === "awaiting_input" &&
        proof.linear.questions.some(({ body }) => body.includes(QUESTION)),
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
    const question = await findOpenQuestion(proof.store, ACME.sessionId);
    proof.expect(
      "the item waits for the restarted agent's open question",
      current?.state === "awaiting_input" &&
        question?.body === QUESTION &&
        question.runId === item.currentRunId &&
        proof.linear.questions.some(({ body }) => body.includes(QUESTION)),
      { state: current?.state, question, posted: proof.linear.questions },
    );
  },
} satisfies Proof;
