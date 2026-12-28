import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock, JOB_KIND } from "../../src/core";
import { getWorkItem, JobLoop, listJobs, OutboxDispatcher, saveCheckpoint } from "../../src/db";
import type { RunAgentOptions, RunAgentResult } from "../../src/acp";
import { writeInstallationAgents } from "../fixture-agents";
import { tempStore } from "../pglite";
import { attachTestWork, testIssue } from "../start-work";
import { waitFor } from "../wait-for";

export async function probeExecutionChanges(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeInstallationAgents(root);
  const store = await tempStore();
  const db = store.db;
  const clock = new FakeClock(1000);
  const jobs = new JobLoop(db, clock);
  let portStarted = false;
  let portJoined = false;
  let cancelReceipts = 0;
  const remote = {
    agentForSession: () => {
      throw new Error("Unexpected helper call");
    },
    agentForItem:
      () =>
      async (options: RunAgentOptions): Promise<RunAgentResult> => {
        portStarted = true;
        await new Promise<void>((resolve) => {
          const finish = () =>
            setTimeout(() => {
              portJoined = true;
              resolve();
            }, 10);
          if (options.signal?.aborted) finish();
          else options.signal?.addEventListener("abort", finish, { once: true });
        });
        return {
          role: options.role,
          stopReason: "cancelled",
          cancelled: true,
          timedOut: false,
          authRequired: false,
          agentExited: true,
        };
      },
    async cancelItem() {
      cancelReceipts += 1;
    },
  };
  const orchestrator = attachTestWork({
    store: db,
    jobs,
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: root,
    remoteExecution: remote,
    issues: [testIssue("PAUSE-1", { mode: "answer" })],
    launch: () => {
      throw new Error("Local agent launch is forbidden");
    },
  });
  try {
    const { id } = await orchestrator.startIssue();
    await saveCheckpoint(db, id, { phase: "running", wipCommit: "preserved-commit" });
    const pending = (async () => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await jobs.tick();
        if (portStarted) return;
      }
    })();
    let ticked = false;
    void pending.then(
      () => (ticked = true),
      () => (ticked = true),
    );
    await waitFor(() => portStarted || ticked, {
      timeoutMs: 12_000,
      what: "the selected remote answer port to start",
    });
    assert(portStarted, "Selected remote answer port must actually start");
    const paused = await orchestrator.pauseItem(id);
    await pending;
    observe(
      "pause joins the selected remote agent before returning",
      paused && portJoined && (await getWorkItem(db, id))?.state === "paused",
      { paused, portStarted, portJoined, cancelReceipts },
    );
    const resumed = await orchestrator.resumeItem(id);
    const pendingJobs = (await listJobs(db))
      .filter((job) => job.status === "pending")
      .map(({ queue, payload }) => ({ queue, payload }));
    observe(
      "resume preserves branch checkpoint and supplies its context to fresh dispatch",
      resumed &&
        (await getWorkItem(db, id))?.state === "queued" &&
        (await getWorkItem(db, id))?.checkpoint?.wipCommit === "preserved-commit" &&
        Bun.deepEquals(pendingJobs, [
          {
            queue: JOB_KIND.resume,
            payload: {
              itemId: id,
              runId: (await getWorkItem(db, id))?.currentRunId,
              reason: "follow_up",
              handoff: "Continue the task from its branch.",
            },
          },
        ]),
      { item: await getWorkItem(db, id), pendingJobs },
    );
    observe(
      "pause refuses nonrunning tasks",
      !(await orchestrator.pauseItem(id)),
      (await getWorkItem(db, id))?.state,
    );
  } finally {
    await orchestrator.shutdown();
    await store.close();
  }
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error("Provide a disposable proof directory");
  const observations: unknown[] = [];
  await probeExecutionChanges(root, (name, passed, observed) => {
    observations.push({ name, passed, observed });
    writeFileSync(join(root, "observations.json"), JSON.stringify(observations, null, 2));
    assert(passed, name);
  });
  console.log(JSON.stringify({ root, observations: observations.length }));
}
