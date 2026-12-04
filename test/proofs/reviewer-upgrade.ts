import type { Proof } from "./harness";

export default {
  covers: [
    "src/loop/orchestrator.ts",
    "src/runner-placement/eligible.ts",
    "test/loop.reviewer-park.test.ts",
  ],
  summary:
    "A reviewer resumes when its runner finishes upgrading and asks when the upgrade stays stuck.",
  agent: () => [],
  async run(proof) {
    const test =
      await Bun.$`bun --no-env-file test test/loop.reviewer-park.test.ts --test-name-pattern upgrading`
        .quiet()
        .nothrow();
    proof.expect(
      "reviewer resumes or asks after 30 minutes",
      test.exitCode === 0,
      test.stderr.toString(),
    );
  },
} satisfies Proof;
