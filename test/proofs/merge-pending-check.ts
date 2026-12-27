import { join } from "node:path";
import { FakeClock, JOB_KIND } from "../../src/core";
import { listJobs } from "../../src/db";
import { type Proof } from "./harness";

const QUEUED = 'Required status check "lint, format, types, test, dashboard build" is queued.';
const clock = new FakeClock(Date.now() + 60_000);

export default {
  covers: [
    "src/loop/orchestrator.ts",
    "src/merge/advance.ts",
    "src/merge/merge-denied.ts",
    "src/merge/step.ts",
    "src/merge/wait.ts",
    "packages/plugin-github/src/github/merge.ts",
    "packages/plugin-github/src/github/readiness.ts",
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
    let ruleReads = 0;
    proof.github.client.request = async (request) => {
      if (request.path.includes("/rules/branches/")) ruleReads++;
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
    await proof.start();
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
      waiting &&
        (await proof.itemState()) === "merge_queue" &&
        (await proof.questions()).length === 0,
      { state: await proof.itemState(), questions: await proof.questions() },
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
      const event = conclusion ? "check_run" : "check_suite";
      return proof.deliverGitHub(event, {
        action: "completed",
        [event]: { head_sha: refused[0], conclusion },
      });
    };
    const waitForRead = (before: number) =>
      proof.waitFor(
        "CI is read and parked",
        async () => reads > before && (await runAt())! > clock.now(),
      );
    clock.advance(60_000);
    const before = reads;
    const backstop = await runAt();
    for (let n = 0; n < 20; n++) await complete("success");
    proof.expect("success leaves CI parked", reads === before && (await runAt()) === backstop);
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
    proof.expect(
      "the early wake defers CI until 60 seconds",
      (await proof.waitFor("the early wake parks", async () => (await runAt()) === due, 5_000)) &&
        reads === before + 2,
    );
    clock.advance(50_000);
    const deferred = await waitForRead(before + 2);
    proof.expect("the deferred wake reads CI once", deferred && reads === before + 3);
    proof.expect("merge turns share the branch-rules cache", ruleReads === 1, ruleReads);
    clock.advance(60_000);
    proof.github.ci.pending = false;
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
      (await proof.questions()).length === 0 &&
        (await proof.posts()).every((update) => update.kind !== "elicitation"),
      await proof.posts(),
    );
  },
} satisfies Proof;
