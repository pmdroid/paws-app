import { waitFor } from "./wait-for";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { OUT_OF_MEMORY_RETRY_BODY, systemClock } from "../src/core";
import { JobLoop, listWorkItemEventRows, listWorkItems, OutboxDispatcher } from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import {
  cloneRunnerPg,
  emptyReview,
  repoLayout,
  stateOfPg,
  tickWithRestartsPg,
  writeOk,
} from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

test("the first OOM stop restarts the item without a question, and the second asks the question that names the runner's memory", async () => {
  const result = await killedTurn({
    errorMessage:
      "The runner stopped this run: the runner ran out of memory during phase agent (3.8 GB on this runner).\n\nLast worker output:\nboom",
    failureReason: "out_of_memory",
  });
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.turns, result.detail).toBe(2);
  expect(result.journal.filter((line) => line.startsWith("oom auto-retry"))).toEqual([
    expect.stringMatching(/^oom auto-retry item=\S+ run=\S+ runner=\S+ move=false$/),
  ]);
  expect(result.restarts).toEqual([
    createHash("sha256").update(OUT_OF_MEMORY_RETRY_BODY).digest("hex"),
  ]);
  expect(result.questions, result.detail).toHaveLength(1);
  expect(result.questions[0]!.body).toStartWith(
    "The runner stopped this run: the runner ran out of memory during phase agent (3.8 GB on this runner). Retry here, or stop?",
  );
  expect(result.questions[0]!.options).toEqual(["Retry here", "Stop"]);
}, 90_000);

test("a worker killed by signal 9 without an OOM kill still fails", async () => {
  const result = await killedTurn({
    errorMessage:
      "The runner stopped this run: worker exited with signal 9 during phase agent.\n\nLast worker output:\nboom",
  });
  expect(result.state, result.detail).toBe("failed");
  expect(result.turns, result.detail).toBe(1);
  expect(result.questions, result.detail).toEqual([]);
}, 90_000);

async function killedTurn(failure: { errorMessage: string; failureReason?: "out_of_memory" }) {
  const layout = await repoLayout("paws-oom-loop-");
  const { db, close } = await tempStore();
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-9",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  let sequence = 0;
  let turns = 0;
  const journalLines: string[] = [];
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    tracker,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ ...repository, remoteUrl: layout.bare }],
    retryBaseMs: 10,
    journal: (line) => journalLines.push(line),
    remoteExecution: {
      agentForSession() {
        throw new Error("This fixture does not request a routing helper");
      },
      agentForItem() {
        return cloneRunnerPg(
          repository,
          async (input: RunAgentOptions): Promise<RunAgentResult> => {
            if (input.prepareOnly) return runAgent(input);
            turns += 1;
            await input.onEvent?.({
              type: "session_update",
              sessionId: "session",
              update: { sessionUpdate: "tool_call", toolCallId: "read", title: "Read" },
            });
            return {
              role: input.role,
              stopReason: "error",
              ...failure,
              cancelled: false,
              timedOut: false,
              authRequired: false,
              agentExited: true,
            };
          },
          db,
        );
      },
    },
    launch(input) {
      sequence += 1;
      const script = path.join(layout.root, `oom-${sequence}.json`);
      writeFileSync(
        script,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps:
            input.purpose === "review"
              ? emptyReview().steps
              : [writeOk(input.worktree), { type: "end", stopReason: "end_turn" }],
        }),
      );
      return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
    },
  });
  try {
    await orchestrator.onLinearEvent(createdEvent());
    const settled = async () =>
      ["awaiting_input", "failed"].includes((await stateOfPg(db, "ENG-9")) ?? "");
    await waitFor(
      async () => {
        if (await settled()) return true;
        await orchestrator.reconcileExecution();
        const job = await tickWithRestartsPg(jobs, orchestrator, db);
        if (job === null) {
          await outbox.tick();
        }
        return await settled();
      },
      { timeoutMs: 60_000, what: "out-of-memory outcome", observe: () => stateOfPg(db, "ENG-9") },
    );
    for (let index = 0; index < 20; index++) {
      await outbox.tick();
      await outbox.idle();
    }
    const itemId = (await listWorkItems(db))[0]!.id;
    return {
      restarts: (await listWorkItemEventRows(db, itemId))
        .filter((row) => row.event === "restart")
        .map((row) => row.payloadDigest),
      turns,
      journal: journalLines,
      state: await stateOfPg(db, "ENG-9"),
      questions: tracker.questions,
      detail: JSON.stringify(tracker.progress.map((update) => `${update.kind}: ${update.body}`)),
    };
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}

function createdEvent(): AcceptedLinearEvent {
  return {
    dedupeKey: "created:issue",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "ses_1",
    issueId: "issue",
    activityId: null,
    actorId: null,
    body: null,
    signal: null,
    updatedAtMs: Date.now(),
    payload: "{}",
  };
}
