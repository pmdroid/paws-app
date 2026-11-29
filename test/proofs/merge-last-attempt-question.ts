import { eq } from "drizzle-orm";
import { JOB_KIND } from "../../src/core";
import { type Proof } from "./harness";
import repeated from "./merge-repeated-failure";

const FAILURE = "Git process cleanup could not be verified";

export default {
  ...repeated,
  covers: ["src/loop/orchestrator.ts", "src/loop/merge-jobs.ts"],
  summary:
    "The third identical merge failure lands on the merge job's last attempt; Paws asks with the error instead of failing the item.",
  gitFault: (args, state) =>
    state === "merge_queue" && args.join(" ") === "rev-parse refs/paws/upstream-main"
      ? FAILURE
      : null,
  async run(proof) {
    await proof.delegate();
    const lastAttempt = () =>
      proof.store.run((q) =>
        q.exec(
          q.orm.update(q.t.job).set({ maxAttempts: 3 }).where(eq(q.t.job.queue, JOB_KIND.merge)),
        ),
      );
    await proof.waitFor(
      "the item asks or fails",
      async () => {
        await lastAttempt();
        return ["awaiting_input", "failed"].includes((await proof.itemState()) ?? "");
      },
      120_000,
    );
    const questions = proof.linear.questions;
    proof.expect(
      "the last attempt asks with the error instead of failing the item",
      (await proof.itemState()) === "awaiting_input" &&
        questions.length === 1 &&
        questions[0]!.body.includes(`3 times in a row with the same error: ${FAILURE}`) &&
        JSON.stringify(questions[0]!.options) === JSON.stringify(["Retry merge"]),
      { state: await proof.itemState(), questions },
    );
  },
} satisfies Proof;
