import { FakeClock, JOB_KIND } from "../../src/core";
import { eq } from "drizzle-orm";
import {
  endPolicyOutageSteps,
  getPolicyOutage,
  listJobs,
  recordPolicyOutageSteps,
} from "../../src/db";
import { ACME, ACME_B, type Proof } from "./harness";
import { widgetAgent } from "./fixtures/widget-agent";

const clock = new FakeClock(Date.now());

export default {
  covers: [
    "src/git/repository-copy.ts",
    "src/git/repository-reader.ts",
    "src/loop/orchestrator.ts",
  ],
  summary: "A GitHub policy read failure retries without a push to main.",
  clock,
  noCi: true,
  restoreCandidateCommits: true,
  agent: widgetAgent,
  async run(proof) {
    const gitAccess = proof.remote.gitAccess.bind(proof.remote);
    let status = 500;
    let reads = 0;
    type Answer = Awaited<ReturnType<typeof gitAccess>>;
    const failed = (retryAfterMs?: number): Answer => ({
      state: "unavailable",
      message: `HTTP ${status}`,
      ...(retryAfterMs === undefined ? {} : { retryAt: Date.now() + retryAfterMs }),
    });
    const shortLimit = Promise.withResolvers<Answer>();
    const shortRead = Promise.withResolvers<void>();
    proof.remote.gitAccess = async (...input) => {
      if (!status) return gitAccess(...input);
      if (++reads === 1 && status === 429) {
        shortRead.resolve();
        return shortLimit.promise;
      }
      return failed(status === 429 ? 60_000 : undefined);
    };
    await proof.start();
    const outage = () => getPolicyOutage(proof.store, ACME.repository);
    const pending = async () =>
      (await listJobs(proof.store)).find(
        (job) =>
          job.queue === JOB_KIND.start && job.status === "pending" && job.runAt > clock.now(),
      );
    const parked = () =>
      proof.waitFor("startup schedules a retry", async () => !!(await pending()));
    const retryMessage = `Couldn't read ${ACME.repository}'s Closeout policy from GitHub (HTTP 500); retrying.`;
    await parked();
    await proof.flushPosts();
    proof.expect(
      "a single 500 leaves the issue queued with a retry message and no outage",
      (await proof.itemState()) === "queued" &&
        (await outage()) === null &&
        (await pending())?.runAt === clock.now() + 15_000 &&
        (await proof.posts()).some(({ body }) => body === retryMessage),
    );
    status = 0;
    clock.advance(15_000);
    proof.expect(
      "the first issue starts on retry with no outage",
      (await proof.waitFor("first issue starts", () => proof.launches.length === 1)) &&
        (await outage()) === null,
    );
    await proof.cancelIssue();
    await proof.waitFor("first issue stops", async () => (await proof.itemState()) === "cancelled");
    status = 500;
    await proof.start(ACME_B);
    await parked();
    const start = (await pending())!;
    const repository = ACME.repository;
    const path = ".agents/closeout.yaml";
    await proof.store.transaction((q) =>
      recordPolicyOutageSteps(q, {
        repository,
        error: "could not read the policy file",
        reason: "unreadable",
        policyPath: path,
        main: "",
        changedBy: null,
        now: clock.now(),
      }),
    );
    clock.advance(1_000);
    status = 429;
    reads = 0;
    const earlier = proof.checkPolicyBlocks();
    await shortRead.promise;
    await proof.checkPolicyBlocks();
    shortLimit.resolve(failed(5_000));
    await earlier;
    await proof.store.transaction((q) => endPolicyOutageSteps(q, repository));
    clock.advance(14_000);
    status = 500;
    proof.expect(
      "a fresh 429 extends the earlier 500 deadline without spending a job attempt",
      (await parked()) &&
        reads === 2 &&
        // Why: The wait GitHub asks for is counted on the real clock, so a few ms of it can be gone.
        Math.abs((await pending())!.runAt - clock.now() - 46_000) < 1_000 &&
        (await pending())?.attempts === start.attempts,
      { late: (await pending())!.runAt - clock.now() - 46_000, reads },
    );
    await proof.store.run((q) =>
      q.exec(q.orm.update(q.t.job).set({ maxAttempts: 2 }).where(eq(q.t.job.id, start.id))),
    );
    clock.advance(46_000);
    await proof.waitFor(
      "the second issue exhausts its start job",
      async () => (await proof.itemState(ACME_B)) === "failed",
    );
    await proof.dispatch();
    proof.expect(
      "an exhausted start job fails the item and admission creates no replacement",
      (await proof.itemState(ACME_B)) === "failed" &&
        (await listJobs(proof.store)).filter((job) => job.queue === JOB_KIND.start).length === 2 &&
        (await outage()) === null,
    );
    clock.advance(30 * 60_000);
    await proof.checkPolicyBlocks();
    proof.expect(
      "the periodic policy check alerts after 31 minutes without opening a question",
      (await outage())?.reason === "no-answer" &&
        (await outage())?.error === "HTTP 500" &&
        (await proof.questions()).length === 0,
      await outage(),
    );
    status = 0;
    clock.advance(120_000);
    await proof.checkPolicyBlocks();
    proof.expect(
      "the next policy check clears the outage without a push",
      (await outage()) === null,
    );
  },
} satisfies Proof;
