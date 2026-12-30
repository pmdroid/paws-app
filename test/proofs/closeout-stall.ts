import { FakeClock, JOB_KIND } from "../../src/core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  claimNextJob,
  enqueueJob,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  saveCheckpoint,
} from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { answerPg } from "../questions";
import { tempStore } from "../pglite";
import { checkCloseout } from "../closeout-liveness";
import { questionEffects } from "../../src/loop/question-effects";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/loop/closeout-quiet.ts",
    "src/liveness/sweep.ts",
    "packages/plugin-github/src/github/ci-result.ts",
    "src/loop/ci-recheck.ts",
    "src/db/item-activity.ts",
    "src/runner-backend/index.ts",
    "src/loop/orchestrator.ts",
    "test/closeout-rules-first.test.ts",
  ],
  summary: "Quiet remote checks ask for help at the limit while a twenty-minute command continues.",
  agent: () => [],
  async run(proof) {
    const child = Bun.spawn(
      [
        "bun",
        "test",
        "test/closeout-rules-first.test.ts",
        "src/loop/closeout-stall.test.ts",
        "test/runner-closeout-restart.test.ts",
        "test/loop.closeout-stall.test.ts",
        "test/candidate-head-replica.test.ts",
        "--test-name-pattern",
        "runner events and a live lease|idle checks|a Closeout check run keeps running|a recorded Closeout CI wait|CI is unreported [(](cancelled|spent)[)]",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    proof.expect(
      "Idle checks recover, and Retry Closeout accepts fresh green CI or runs tests locally without repeating the question",
      status === 0,
      { stdout, stderr },
    );
    const { db, close } = await tempStore();
    try {
      const clock = new FakeClock(Date.now() + 1000);
      await insertQueuedItem(db, { id: "quiet", sessionKey: "quiet-session", now: clock.now() });
      await beginImplementRun(db, "quiet", clock.now());
      await applyWorkItemEvent(db, "quiet", "turn_ended", { now: clock.now() });
      await saveCheckpoint(db, "quiet", {
        phase: "verifying",
        baseSha: "base",
        wipCommit: "head",
      });
      const oldJob = await enqueueJob(db, {
        queue: JOB_KIND.reverify,
        payload: { itemId: "quiet" },
        now: clock.now(),
      });
      await claimNextJob(db, { now: clock.now(), leaseMs: 120 * 60_000 });
      const lines: string[] = [];
      let since = clock.now();
      let running = true;
      const recover = () =>
        checkCloseout(db, {
          now: clock.now(),
          checksActivity: () => ({ since, running }),
          cancel: async () => {},
          journal: (line) => lines.push(line),
        });
      clock.advance(20 * 60_000);
      await recover();
      proof.expect("a twenty-minute command continues", lines.length === 0);
      running = false;
      since = clock.now();
      clock.advance(70 * 60_000 - 1);
      await recover();
      proof.expect(
        "the quiet limit gives the command the full window",
        (await getWorkItem(db, "quiet"))?.state === "verifying",
      );
      clock.advance(1);
      await recover();
      proof.expect(
        "the sweep schedules no blind retries",
        (await listJobs(db)).filter((j) => j.queue === JOB_KIND.reverify && j.id !== oldJob)
          .length === 0,
      );
      proof.expect(
        "the leased quiet job was cancelled",
        (await listJobs(db)).find((job) => job.id === oldJob)?.status === "cancelled",
      );
      proof.expect(
        "the quiet deadline asks a person",
        (await getWorkItem(db, "quiet"))?.state === "awaiting_input",
        await findOpenQuestion(db, "quiet-session"),
      );
      await answerPg(
        db,
        {
          sessionId: "quiet-session",
          deliveryId: "retry-answer",
          body: "Retry Closeout",
          answeredBy: "pascal",
          now: clock.now(),
        },
        questionEffects(db, { now: clock.now() }),
      );
      proof.expect(
        "person retries verification on the same head",
        (await getWorkItem(db, "quiet"))?.state === "verifying" &&
          (await getWorkItem(db, "quiet"))?.checkpoint?.wipCommit === "head",
      );
    } finally {
      await close();
    }
  },
} satisfies Proof;
