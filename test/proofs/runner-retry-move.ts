import { vmRetry } from "../vm-retry-fixture";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/issue-vm/replace.ts",
    "src/loop/vm-retry.ts",
    "src/loop/question-effects.ts",
    "src/runner-placement/session.ts",
  ],
  summary:
    "An answered memory question retires the old VM and resumes the same run at the configured size.",
  agent: () => [],
  async run(proof) {
    const w = await vmRetry(proof.store);
    proof.expect(
      "the question names the checkpoint",
      w.question.body.includes("checkpoint aaaaaaaa"),
    );
    await w.answer();
    proof.expect("the old VM is retiring", (await w.latest())?.state === "deleting");
    await w.sweep();
    await w.place(8);
    await w.place(8);
    const item = await w.item();
    proof.expect(
      "one replacement uses the updated size",
      (await w.rows()).length === 2 && (await w.latest())?.spec?.memoryGb === 8,
    );
    proof.expect(
      "the run keeps its checkpoint",
      item?.currentRunId === w.runId && item.checkpoint?.wipCommit === "a".repeat(40),
    );
  },
} satisfies Proof;
