import type { Proof } from "./harness";

export default {
  covers: [
    "src/loop/closeout-help.ts",
    "src/loop/orchestrator.ts",
    "test/loop.visual-review.test.ts",
  ],
  summary:
    "A failed reviewer is asked again after an approval of the pictures, and the approval stays.",
  agent: () => [],
  async run(proof) {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "test",
        "-t",
        "a failing reviewer is asked again",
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
