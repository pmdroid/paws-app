import { join } from "node:path";
import { listCiReruns, listCiRounds, listWorkItems } from "../../src/db";
import ci, { failRerun, startWithFailedCi, waitingForCi } from "./ci-agent-rerun";
import type { Proof } from "./harness";

export default {
  ...ci,
  covers: ["src/repository-config/**", "src/merge/ci-rerun.ts", "src/merge/advance.ts"],
  summary:
    "Main sets two CI re-runs and one fix round despite higher limits on the pull request branch.",
  files: { ".agents/paws.yaml": "version: 1\nlimits: { ci_reruns: 2, ci_fix_attempts: 1 }\n" },
  env: { PAWS_DEFAULT_CI_FIX_ATTEMPTS: "4" },
  config: "\n[merge]\nci_fix_attempts = 5\n",
  policy: ci.policy.replace("fix_rounds_per_item: 1", "fix_rounds_per_item: 4"),
  agent(input) {
    const steps = ci.agent(input);
    return steps[0]?.type === "fs_write"
      ? [
          ...steps,
          {
            type: "fs_write",
            path: join(input.worktree, ".agents/paws.yaml"),
            content: "version: 1\nlimits: { ci_reruns: 3, ci_fix_attempts: 10 }\n",
          },
        ]
      : steps;
  },
  async run(proof) {
    const reruns = await startWithFailedCi(proof);
    proof.expect(
      "main allows a second automatic re-run on the same head",
      await proof.waitFor(
        "second CI re-run",
        async () => reruns() === 2 && (await waitingForCi(proof)),
      ),
    );
    await failRerun(proof, "second-rerun-failed");
    const asked = await proof.waitFor(
      "CI fix turn asks",
      async () => (await proof.itemState()) === "awaiting_input",
    );
    const [item] = await listWorkItems(proof.store);
    const records = await listCiReruns(proof.store, item!.id);
    const [round] = await listCiRounds(proof.store, item!.id);
    proof.expect(
      "the branch cannot authorize a third re-run or raise the fix limit",
      asked &&
        reruns() === 2 &&
        records.length === 2 &&
        records.every(({ source }) => source === "automatic") &&
        round?.fixLimit === 1 &&
        round.next === "agent" &&
        proof.launches.length === 2 &&
        (await proof.questions()).length === 1,
      { records, round, questions: await proof.questions() },
    );
  },
} satisfies Proof;
