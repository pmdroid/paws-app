import { RecoveryBudgetExhausted } from "../../src/core";
import { syncSteps } from "../../src/db";
import { seed } from "../pglite-fixtures";
import { workspaceWithRunners } from "../runner-slot-fixture";
import type { Proof } from "./harness";

let runnerId: string;

export default {
  covers: ["src/loop/recovery-budget.ts"],
  summary: "An exhausted turn opens one Linear question and stops after the person answers Stop.",
  itemRunners: (_q, _id, { agent }) =>
    syncSteps(() => ({
      repository: "acme/widgets",
      agent,
      runners:
        agent === "codex" || agent === "claude"
          ? [{ id: runnerId, name: "Fixture", rejection: null, hostConfig: null }]
          : [],
    })),
  linearTaskModes: true,
  agent(input) {
    if (input.purpose === "classify")
      return [
        {
          type: "update",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: '> {"mode":"answer","understood":"Explain the widgets."}',
            },
          },
        },
      ];
    if (input.purpose === "answer")
      throw new RecoveryBudgetExhausted(
        3,
        [
          { where: "runner-1", reason: "Interrupted" },
          { where: "runner-2", reason: "Lost session" },
          { where: "runner-3", reason: "Crashed" },
        ],
        false,
        new Error("Crashed"),
      );
    return [];
  },
  async run(proof) {
    const { pair } = await workspaceWithRunners(proof.store);
    runnerId = await pair("Fixture", 2, null);
    await seed(proof.store, (q) => q.orm.delete(q.t.workspaceRepository));
    await proof.delegate();
    const waiting = await proof.waitFor(
      "recovery question in Linear",
      async () =>
        (await proof.itemState()) === "awaiting_input" && proof.linear.questions.length > 0,
    );
    const [question] = proof.linear.questions;
    proof.expect(
      "Paws asks once and names all three attempts",
      waiting &&
        proof.linear.questions.length === 1 &&
        Boolean(question?.body.includes("3. runner-3: Crashed")),
      proof.linear.questions,
    );
    const firstRun = await proof.itemRunId();
    await proof.answerInLinear("Retry on another agent");
    const retried = await proof.waitFor(
      "alternate agent runs with a fresh budget",
      async () => proof.linear.questions.length === 2,
    );
    proof.expect(
      "Retry on another agent starts Codex in a fresh run",
      retried &&
        (await proof.itemRunId()) !== firstRun &&
        proof.launches.some(
          (launch) => launch.purpose === "answer" && launch.profile?.agent === "codex",
        ),
    );
    const alternateRun = await proof.itemRunId();
    await proof.answerInLinear("Retry");
    proof.expect(
      "Retry starts a fresh run",
      await proof.waitFor(
        "Retry runs again",
        async () =>
          (await proof.itemState()) === "awaiting_input" &&
          (await proof.itemRunId()) !== alternateRun,
      ),
    );
    await proof.answerInLinear("Stop");
    const stopped = await proof.waitFor(
      "Stop ends the item",
      async () => (await proof.itemState()) === "failed",
    );
    proof.expect(
      "Stop applies answer_stopped",
      stopped && (await proof.transitions()).some((step) => step.event === "answer_stopped"),
    );
  },
} satisfies Proof;
