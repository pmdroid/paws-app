import { eq } from "drizzle-orm";
import { JOB_KIND } from "../../src/core";
import { listJobs } from "../../src/db";
import { acceptGitHubDelivery } from "../../src/loop";
import mainMoved from "./main-moved";
import type { Proof } from "./harness";

export default {
  covers: ["src/loop/ci-recheck.ts", "src/loop/change-ci.ts", "src/loop/merge-jobs.ts"],
  summary:
    "After a CI fix the merge-queue re-check finds CI still running: it reads CI once and waits, and a check_run delivery for the pull request's branch wakes it, so the item merges long before the 15-minute backstop read.",
  ciPending: true,
  policy: `specVersion: "0.1"\nitems:\n  - id: test\n    kind: command\n    gate: beforePR\n    exec: ["true"]\n    timeoutSeconds: 10\n    ci: "ci"\n`,
  agent: mainMoved.agent,
  async run(proof) {
    const { ci } = proof.github;
    const readinessReads = () => proof.github.calls.filter((c) => c.path === "/graphql").length;
    const pull = "/repos/acme/widgets/pulls/1";
    const seen = { waitingReads: -1, deliveredReads: -1, woke: false };
    let reread = false;
    let ciUnavailable = true;
    let faultAt = 0;
    const ciWaitMarked = async () =>
      (await listJobs(proof.store)).some(
        (job) =>
          job.status === "running" &&
          (job.payload as { awakeWait?: { kind?: string } }).awakeWait?.kind === "ci",
      );
    const deliverOnceWaiting = async () => {
      while (!(await ciWaitMarked())) await new Promise((resolve) => setTimeout(resolve, 50));
      seen.waitingReads = readinessReads();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      seen.deliveredReads = readinessReads();
      ci.pending = false;
      const branch = proof.github.opened[0]!.head;
      seen.woke = await acceptGitHubDelivery(
        proof.store,
        {
          deliveryId: "check-run-completed",
          event: "check_run",
          payload: JSON.stringify({
            action: "completed",
            check_run: { conclusion: "failure", check_suite: { head_branch: branch } },
          }),
        },
        Date.now(),
      );
    };
    const fake = proof.github.client.request.bind(proof.github.client);
    proof.github.client.request = async (request) => {
      const readiness =
        request.path === "/graphql" &&
        !(request.body as { query: string }).query.startsWith("query PullReview");
      const recheck = readiness && proof.launches.length >= 2 && !reread;
      const down = recheck || (faultAt > 0 && request.path === pull);
      if (down && ciUnavailable) {
        faultAt = faultAt || Date.now();
        return { status: 502, body: { message: "Bad Gateway" } };
      }
      if (recheck) {
        ci.failed = false;
        ci.pending = true;
        reread = true;
        void deliverOnceWaiting();
      }
      return fake(request);
    };
    ci.failed = true;
    await proof.delegate();
    await proof.waitFor(
      "the lane reads failed and running CI",
      async () => (await proof.itemState()) === "merge_queue" && readinessReads() >= 2,
    );
    ci.pending = false;
    const heldReverify = async () =>
      (await listJobs(proof.store)).find(
        (job) =>
          job.queue === JOB_KIND.reverify &&
          job.status === "pending" &&
          faultAt > 0 &&
          job.runAt >= faultAt + 300_000,
      );
    await proof.waitFor(
      "a GitHub that answers 502 defers verification",
      async () => !!(await heldReverify()),
      85_000,
    );
    const parked = await heldReverify();
    proof.expect(
      "the item stays verifying without a failure or question",
      parked !== undefined &&
        (await proof.itemState()) === "verifying" &&
        (await proof.transitions()).every(({ to }) => to !== "failed") &&
        proof.linear.questions.length === 0,
      parked,
    );
    if (!parked) return;
    ciUnavailable = false;
    await proof.store.run((q) =>
      q.exec(q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.id, parked.id))),
    );
    const merged = await proof.waitFor(
      "the CI fix's re-check waits for CI, a check_run delivery wakes it and the item merges",
      async () => (await proof.itemState()) === "merged",
      120_000,
    );
    proof.expect(
      "one CI fix turn ran",
      proof.launches.length === 2,
      proof.launches.map((l) => l.purpose),
    );
    proof.expect(
      "the re-check read CI once, then waited for a delivery without reading GitHub again",
      seen.waitingReads > 0 && seen.deliveredReads === seen.waitingReads && seen.woke,
      seen,
    );
    proof.expect(
      "the woken re-check reads green CI and the item merges",
      merged && proof.github.merged.size === 1,
      await proof.itemState(),
    );
  },
} satisfies Proof;
