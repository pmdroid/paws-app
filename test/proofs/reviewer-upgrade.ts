import type { Proof } from "./harness";

export default {
  covers: [
    "src/loop/orchestrator.ts",
    "src/runner-placement/eligible.ts",
    "test/loop.reviewer-park.test.ts",
  ],
  summary:
    "An upgrading runner parks its reviewer, then the reviewer starts when the runner is ready. A stuck upgrade prompts a question naming the runner.",
  agent: () => [],
  async run(proof) {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "test",
        "test/loop.reviewer-park.test.ts",
        "--test-name-pattern",
        "upgrading",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    proof.expect("reviewer resumes after an upgrade and asks after a stuck upgrade", status === 0, {
      stdout,
      stderr,
    });
  },
} satisfies Proof;
