import { join } from "node:path";
import { FakeClock, JOB_KIND } from "../../src/core";
import { listJobs } from "../../src/db";
import { type Proof } from "./harness";

const QUEUED = 'Required status check "lint, format, types, test, dashboard build" is queued.';
const clock = new FakeClock(Date.now() + 60_000);

export default {
  covers: [
    "src/merge/advance.ts",
    "src/merge/merge-denied.ts",
    "src/merge/step.ts",
    "src/merge/wait.ts",
    "src/github/merge.ts",
    "src/github/readiness.ts",
    "src/loop/merge-jobs.ts",
  ],
  summary:
    "A pending check holds the merge. Success deliveries leave it parked, a completed suite wakes it, and repeat wakes on the same head share a readiness read before it merges.",
  clock,
  agent: (input) =>
    input.purpose === "implement"
      ? [
          { type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "12\n" },
          { type: "terminal", command: "git", args: ["add", "widgets.txt"], cwd: input.worktree },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-q", "-m", "Count widgets per shelf"],
            cwd: input.worktree,
          },
        ]
      : [],
  async run(proof) {
    const fake = proof.github.client.request.bind(proof.github.client);
    const refused: string[] = [];
    let reads = 0;
    proof.github.client.request = async (request) => {
      if (
        (request.body as { query?: string } | undefined)?.query?.startsWith("query MergeReadiness")
      )
        reads++;
      if (refused.length === 0 && request.method === "PUT" && request.path.endsWith("/merge")) {
        refused.push((request.body as { sha: string }).sha);
        proof.github.ci.pending = true;
        clock.advance(60_000);
        return {
          status: 405,
          body: { message: "Repository rule violations found", errors: [{ message: QUEUED }] },
        };
      }
      return fake(request);
    };
    await proof.delegate();
    await proof.waitFor("the head waits", async () => (await proof.itemState()) === "merge_queue");
    proof.expect(
      "age the Paws publication record",
      await proof.waitFor("publication is recorded", () => proof.ageCandidate()),
    );
    let payload: { ciWaitHead?: string; ciWaitChecks?: unknown } | undefined;
    const waiting = await proof.waitFor(
      "the parked merge job records the queued check",
      async () => {
        if (refused.length !== 1) return false;
        const job = (await listJobs(proof.store)).find(
          (row) => row.queue === JOB_KIND.merge && row.status === "pending",
        );
        payload = job?.payload as typeof payload;
        return (
          payload?.ciWaitHead === refused[0] &&
          Bun.deepEquals(payload?.ciWaitChecks, [
            {
              name: "ci",
              state: "queued",
              required: false,
              url: null,
              startedAt: null,
              completedAt: null,
            },
          ])
        );
      },
      120_000,
    );
    proof.expect(
      "the refusal leaves the item waiting in the merge queue, not asking",
      waiting && (await proof.itemState()) === "merge_queue" && proof.linear.questions.length === 0,
      { state: await proof.itemState(), questions: proof.linear.questions },
    );
    proof.expect(
      "the parked merge job records the queued check on the pending head",
      waiting,
      payload,
    );
    if (!waiting) return;
    const runAt = async () =>
      (await listJobs(proof.store)).find(
        (job) => job.queue === JOB_KIND.merge && job.status === "pending",
      )?.runAt;
    const complete = (conclusion?: string) => {
      const check = { head_sha: refused[0], conclusion };
      return conclusion
        ? proof.deliverGitHub("check_run", { action: "completed", check_run: check })
        : proof.deliverGitHub("check_suite", { action: "completed", check_suite: check });
    };
    const waitForRead = (before: number) =>
      proof.waitFor(
        "CI is read and parked",
        async () => reads > before && (await runAt())! > clock.now(),
        5_000,
      );
    clock.advance(60_000);
    const before = reads;
    const backstop = await runAt();
    for (let n = 0; n < 20; n++) await complete("success");
    proof.expect(
      "20 success deliveries leave CI parked",
      reads === before && (await runAt()) === backstop,
    );
    for (const [offset, conclusion] of [undefined, "failure"].entries()) {
      await complete(conclusion);
      proof.expect(
        "the delivery reads CI once",
        (await waitForRead(before + offset)) && reads === before + offset + 1,
        conclusion ?? "check_suite",
      );
      clock.advance(offset === 0 ? 60_000 : 10_000);
    }
    const due = clock.now() + 50_000;
    await complete();
    await proof.waitFor(
      "the early wake parks",
      async () => (await runAt()) === due || reads > before + 2,
      5_000,
    );
    proof.expect(
      "the early wake defers CI until 60 seconds",
      (await runAt()) === due && reads === before + 2,
    );
    clock.advance(50_000);
    proof.expect(
      "the deferred wake reads CI once",
      (await waitForRead(before + 2)) && reads === before + 3,
    );
    clock.advance(60_000);
    proof.github.ci.pending = false;
    await complete();
    const merged = await proof.waitFor(
      "the item is merged",
      async () =>
        ["merged", "failed", "manual", "awaiting_input"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect(
      "the same head merges once the check passes",
      merged && (await proof.itemState()) === "merged" && proof.github.merged.get(1) === refused[0],
      { state: await proof.itemState(), refused, merged: [...proof.github.merged] },
    );
    proof.expect(
      "nobody was asked",
      proof.linear.questions.length === 0 &&
        proof.linear.progress.every((update) => update.kind !== "elicitation"),
      proof.linear.progress,
    );
  },
} satisfies Proof;
