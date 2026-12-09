import { eq } from "drizzle-orm";
import { FakeClock } from "../../src/core";
import {
  bindLinearSessionTask,
  bindWorkItemRepository,
  enqueueOutbox,
  ensureLinearSession,
  insertQueuedItem,
  recordRebaseReturn,
} from "../../src/db";
import { saveChangedPaths, seed } from "../pglite-fixtures";
import type { Proof } from "./harness";

const clock = new FakeClock(Date.now());
const sessionId = "session-waiting";
const waiting = "PAS-3432";
const blocker = "PAS-3429";
const files = ["src/orchestrator.ts", "src/session-progress.ts"];

export default {
  covers: ["src/loop/orchestrator.ts", "src/loop/session-progress.ts"],
  summary: "Linear keeps the blocker and overlapping filenames in the active wait step.",
  config: "[merge]\nconflict_prone_after = 1\n",
  clock,
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const repository = { owner: "o", repo: "r", remoteUrl: "https://github.com/o/r" };
    for (const id of [blocker, waiting]) {
      const item = await insertQueuedItem(db, {
        id,
        now: clock.now(),
        sessionKey: id === waiting ? sessionId : "session-blocker",
      });
      await bindWorkItemRepository(db, id, repository);
      if (id === waiting) {
        await ensureLinearSession(db, { sessionId, issueId: item.linearIssueId, now: clock.now() });
        await bindLinearSessionTask(db, sessionId, item.delegationId);
      }
      await saveChangedPaths(db, { itemId: id, head: id, paths: files, recordedAt: clock.now() });
    }
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "verifying" }).where(eq(q.t.workItem.id, blocker)),
    );
    await recordRebaseReturn(db, {
      itemId: blocker,
      jobId: 1,
      candidate: "older-head",
      reason: "merge",
      files,
      recordedAt: clock.now(),
    });

    const updates = () =>
      proof.linear.sessionUpdates.filter((update) => update.sessionId === sessionId);
    const summaries = () => updates().flatMap((update) => update.summary ?? []);
    const expectWait = (label: string, content: string) => {
      const plan = updates().findLast((update) => update.plan)?.plan ?? [];
      const waits = plan.filter((step) => step.content.startsWith("Waiting for "));
      proof.expect(label, Bun.deepEquals(waits, [{ content, status: "inProgress" }]), waits);
    };

    await proof.dispatch();
    await proof.flushLinear();
    expectWait(
      "The pre-PR plan names the blocker and both files",
      "Waiting for PAS-3429 to merge (both change orchestrator.ts, session-progress.ts)",
    );
    const before = summaries();
    proof.expect(
      "The pre-PR summary keeps its wording",
      before.includes(
        "PAS-3432 held: waiting for PAS-3429 to merge (both change orchestrator.ts, session-progress.ts)",
      ),
      before,
    );

    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: sessionId,
      idempotencyKey: `pull-request-ready:${waiting}:0`,
      delivery: "ordered",
      payload: { sessionId, itemId: waiting, kind: "response", body: "Pull request opened." },
      now: clock.now(),
    });
    await proof.flushLinear();
    const activities = () =>
      proof.linear.progress.filter((update) => update.sessionId === sessionId);
    const response = activities().findIndex((update) => update.kind === "response");
    proof.expect("Linear received the pull request response", response >= 0, activities());
    clock.advance(130_000);
    await saveChangedPaths(db, {
      itemId: waiting,
      head: waiting,
      paths: [files[1]!],
      recordedAt: clock.now(),
    });
    await proof.dispatch();
    await proof.flushLinear();
    expectWait(
      "The post-PR plan replaces the old step and names the remaining file",
      "Waiting for PAS-3429 to merge (both change session-progress.ts)",
    );
    proof.expect(
      "The wait leaves the post-PR summary alone",
      Bun.deepEquals(summaries(), before),
      summaries(),
    );
    const persistentThoughts = activities()
      .slice(response + 1)
      .filter((update) => update.kind === "thought" && !update.ephemeral);
    proof.expect(
      "The post-PR wait adds no persistent thought",
      persistentThoughts.length === 0,
      persistentThoughts,
    );
  },
} satisfies Proof;
