import type { Proof } from "./harness";

export default {
  covers: [
    "src/loop/closeout-help.ts",
    "src/loop/orchestrator.ts",
    "test/loop.visual-review.test.ts",
  ],
  summary: "A failed reviewer retries three times alongside visual review, then asks once.",
  agent: () => [],
  async run(proof) {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "test",
        "-t",
        "a failing reviewer retries",
        "test/loop.visual-review.test.ts",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    proof.expect("reviewer failure backoff and visual review answers", status === 0, {
      stdout,
      stderr,
    });
  },
} satisfies Proof;
