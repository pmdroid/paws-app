import { createCloseoutGate } from "../../src/closeout";
import { JOB_KIND, RecoveryBudgetExhausted } from "../../src/core";
import { enqueueJob, listJobs, listWorkItemsByStates } from "../../src/db";
import { widgetAgent } from "./fixtures/widget-agent";
import type { Proof } from "./harness";

let exhausting = false;

export default {
  covers: ["src/loop/orchestrator.ts"],
  summary: "Recovery exhaustion during reverification asks in Linear and ends the job.",
  ciPending: true,
  agent: widgetAgent,
  closeoutGate(options) {
    const gate = createCloseoutGate(options);
    return {
      ...gate,
      async run(input) {
        if (exhausting)
          throw new RecoveryBudgetExhausted(
            2,
            [
              { where: "runner-1", reason: "Worker exited" },
              { where: "runner-2", reason: "Worker exited" },
            ],
            true,
            new Error("Worker exited"),
          );
        return gate.run(input);
      },
    };
  },
  async run(proof) {
    await proof.delegate();
    const waiting = await proof.waitFor(
      "the first verification passes and the pull request waits on CI",
      async () => (await proof.itemState()) === "merge_queue" && proof.github.opened.length === 1,
    );
    proof.expect("the first verification passes", waiting);
    if (!waiting) return;
    const [item] = await listWorkItemsByStates(proof.store, ["merge_queue"]);
    exhausting = true;
    const id = await enqueueJob(proof.store, {
      queue: JOB_KIND.reverify,
      now: Date.now(),
      payload: { itemId: item!.id },
    });
    const asked = await proof.waitFor(
      "the reverify job ends and Linear receives the recovery question",
      async () =>
        (await proof.itemState()) === "awaiting_input" &&
        proof.linear.questions.length === 1 &&
        (await listJobs(proof.store)).some((job) => job.id === id && job.status === "done"),
    );
    const job = (await listJobs(proof.store)).find((candidate) => candidate.id === id);
    const body = proof.linear.questions[0]?.body ?? "";
    const commit = item!.checkpoint?.wipCommit;
    proof.expect(
      "reverify ends on the first attempt and asks about both failed runs and the saved commit",
      asked &&
        job?.attempts === 1 &&
        body.includes("2. runner-2: Worker exited") &&
        Boolean(commit && body.includes(`WIP commit ${commit}`)),
      { job, questions: proof.linear.questions },
    );
  },
} satisfies Proof;
