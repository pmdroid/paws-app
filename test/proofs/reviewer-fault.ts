import type { Proof } from "./harness";

export default {
  covers: ["src/loop/closeout-help.ts", "src/alerts/alerts.ts", "test/loop.reviewer-fault.test.ts"],
  summary:
    "Unreadable reviews exhaust the backoff, ask once, and alert after three distinct items.",
  agent: () => [],
  async run(proof) {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", "test", "test/loop.reviewer-fault.test.ts"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    proof.expect("reviewer failure backoff, answers, and alert", status === 0, { stdout, stderr });
  },
} satisfies Proof;
