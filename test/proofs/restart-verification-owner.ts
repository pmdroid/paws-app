import type { Proof } from "./harness";

export default {
  covers: ["src/loop/orchestrator.ts", "src/db/runner-lease.ts"],
  summary:
    "Verification after a restart ends the run that was left open, and a long check that is alive isn't interrupted.",
  agent: () => [],
  async run(proof) {
    const child = Bun.spawn(
      [
        "bun",
        "test",
        "test/loop.closeout-stall.test.ts",
        "--test-name-pattern",
        "a reverify after restart handles an active (verifying|merge_queue) run|a prolonged sibling ownership hold",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    proof.expect("restart and live-owner scenarios pass", status === 0, { stdout, stderr });
  },
} satisfies Proof;
