import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { JOB_KIND } from "../../src/core";
import { listJobs, mergeWaitsSteps } from "../../src/db";
import { createFetchGitHubClient } from "../../packages/plugin-github/src/github";
import { type Proof } from "./harness";

export default {
  covers: [
    "packages/plugin-github/src/github/client.ts",
    "packages/plugin-github/src/github/pull-mergeable.ts",
    "src/loop/merge-jobs.ts",
  ],
  summary:
    "GitHub answers the merge step with a spent rate limit; the merge waits for the reset without spending an attempt, then merges.",
  ciPending: true,
  agent: (input) =>
    input.purpose === "implement"
      ? [
          { type: "fs_write", path: join(input.worktree, "shelves.txt"), content: "4\n" },
          { type: "terminal", command: "git", args: ["add", "shelves.txt"], cwd: input.worktree },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-q", "-m", "Count shelves"],
            cwd: input.worktree,
          },
        ]
      : [],
  async run(proof) {
    const resetAt = Math.ceil((Date.now() + 20 * 60_000) / 1000) * 1000;
    const limited = createFetchGitHubClient(
      async () =>
        new Response(JSON.stringify({ message: "API rate limit exceeded for installation ID 2" }), {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetAt / 1000) },
        }),
    );
    const fake = proof.github.client.request.bind(proof.github.client);
    let answered = 0;
    proof.github.client.request = async (request) => {
      if (answered < 3 && request.path.includes("/git/ref/heads/")) {
        if ((await proof.itemState()) === "merge_queue") {
          answered += 1;
          return limited.request(request);
        }
      }
      return fake(request);
    };
    await proof.start();
    await proof.waitFor("the head waits", async () => (await proof.itemState()) === "merge_queue");
    const clock = new Date(resetAt).toISOString().slice(11, 16);
    for (let wait = 1; wait <= 3; wait++) {
      const parked = async () =>
        (await listJobs(proof.store)).find(
          (job) =>
            job.queue === JOB_KIND.merge &&
            job.status === "pending" &&
            answered === wait &&
            job.runAt >= resetAt + 30_000,
        );
      await proof.waitFor(`rate limit ${wait} parks the merge`, async () => !!(await parked()));
      const job = await parked();
      const id = (job?.payload as { itemId: string })?.itemId;
      const record = id ? (await proof.store.run((q) => mergeWaitsSteps(q, [id]))).get(id) : null;
      proof.expect(
        `rate limit ${wait}: the merge waits for the reset plus 30 s and keeps its attempts`,
        job !== undefined &&
          job.attempts === 0 &&
          job.runAt < resetAt + 90_000 &&
          record?.reason === "rate_limit" &&
          record.line === `Waiting for GitHub's API rate limit to reset at ${clock} UTC`,
        job,
      );
      await proof.store.run((q) =>
        q.exec(
          q.orm
            .update(q.t.job)
            .set({ runAt: 0 })
            .where(and(eq(q.t.job.queue, JOB_KIND.merge), eq(q.t.job.status, "pending"))),
        ),
      );
    }
    let calls = 0;
    let refused = 0;
    proof.github.client.request = (request) => {
      calls++;
      if (request.method !== "GET" || !/\/pulls\/\d+$/.test(request.path)) return fake(request);
      refused++;
      return limited.request(request);
    };
    const held = async () =>
      (await listJobs(proof.store)).find(
        (job) =>
          job.queue === JOB_KIND.merge &&
          job.status === "pending" &&
          refused > 0 &&
          job.runAt >= resetAt + 30_000,
      );
    await proof.waitFor("the pull request read parks the merge", async () => !!(await held()));
    const hold = await held();
    let ticks = 0;
    const before = calls;
    await proof.waitFor("three scheduler ticks during the hold", async () => ++ticks === 4);
    proof.expect(
      "the wait for the reset stops GitHub calls without spending an attempt",
      hold?.attempts === 0 && calls === before && proof.github.merged.size === 0,
      hold,
    );
    proof.github.client.request = fake;
    proof.github.ci.pending = false;
    if (hold)
      await proof.store.run((q) =>
        q.exec(q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.id, hold.id))),
      );
    const merged = await proof.waitFor(
      "the item is merged",
      async () => ["merged", "failed", "manual"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect(
      "the item merged after the reset",
      merged && (await proof.itemState()) === "merged",
      {
        state: await proof.itemState(),
      },
    );
    proof.expect(
      "nobody was asked and nothing failed",
      (await proof.posts()).every(
        (update) => update.kind !== "error" && update.kind !== "elicitation",
      ),
      await proof.posts(),
    );
  },
} satisfies Proof;
