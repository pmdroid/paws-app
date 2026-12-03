import { afterEach, expect, test } from "bun:test";
import { FakeClock, JOB_KIND, RecoveryBudgetExhausted } from "../core";
import {
  beginImplementRun,
  closeFallbackAttemptsSteps,
  fallbackHistorySteps,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listWorkItemEventRows,
  recordFallbackAttemptSteps,
} from "../db";
import { answerSteps } from "../questions";
import { askSteps } from "./operations";
import { questionEffects } from "./question-effects";
import {
  RECOVERY_BUDGET_REASON,
  RETRY_ANOTHER_AGENT,
  recoveryBudgetQuestion,
} from "./recovery-budget";
import { tempStore } from "../../test/pglite";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const spent = new RecoveryBudgetExhausted(
  3,
  [
    { where: "agentbox", reason: "Interrupted" },
    { where: "goldbox", reason: "Lost the session" },
    { where: "spare-box", reason: "Crashed" },
  ],
  false,
  new Error("Crashed"),
);

test("the question names every attempt, where it ran, why it stopped and the WIP commit", () => {
  expect(recoveryBudgetQuestion("ENG-7", spent, "0123456789abcdef", "paws/eng-7")).toBe(
    [
      "ENG-7 stopped after 3 attempts. That's as many as Paws tries on its own.",
      "1. agentbox: Interrupted\n2. goldbox: Lost the session\n3. spare-box: Crashed",
      "The work is saved at WIP commit 0123456789abcdef on `paws/eng-7`.",
      "Choose Retry to try again with a fresh recovery budget, or Stop.",
    ].join("\n\n"),
  );
  const repeated = new RecoveryBudgetExhausted(2, spent.stops.slice(0, 2), true, new Error("x"));
  expect(recoveryBudgetQuestion("ENG-7", repeated, null, "paws/eng-7")).toContain(
    "The same failure happened twice in a row on different runners or accounts, so Paws stopped early.",
  );
});

async function answerSpentBudget(answer: string) {
  const clock = new FakeClock(20_000);
  const { db, close } = await tempStore();
  open.push(close);
  const item = await insertQueuedItem(db, { id: "acme-7", sessionKey: "ses", now: clock.now() });
  const { run } = await beginImplementRun(db, item.id, clock.now());
  await db.transaction(function* (q) {
    yield* recordFallbackAttemptSteps(q, {
      runId: run.id,
      callId: `implementer:work:${run.id}`,
      policyKey: "policy",
      outcome: "failed",
      runnerId: "agentbox",
      excludedKey: "agentbox",
      now: clock.now(),
    });
    yield* closeFallbackAttemptsSteps(q, run.id, null, clock.now());
    yield* askSteps(
      q,
      { itemId: item.id, runId: run.id, sessionId: "ses" },
      "runner-wait",
      recoveryBudgetQuestion("ACME-7", spent, null, "paws/acme-7"),
      {
        options: [
          "Retry",
          { label: RETRY_ANOTHER_AGENT, value: `${RETRY_ANOTHER_AGENT} (codex)` },
          "Stop",
        ],
        reason: RECOVERY_BUDGET_REASON,
        now: clock.now(),
      },
    );
  });
  expect(
    await db.run((q) => fallbackHistorySteps(q, run.id, `implementer:work:${run.id}`, "policy")),
  ).toEqual({ excluded: [], recoveries: 0 });
  clock.advance(60_000);
  const outcome = await db.transaction((q) =>
    answerSteps(
      q,
      {
        sessionId: "ses",
        deliveryId: "reply",
        body: answer,
        answeredBy: "pascal",
        now: clock.now(),
      },
      questionEffects(db, { now: clock.now() }),
    ),
  );
  expect(outcome.status).toBe("answered");
  return {
    state: (await getWorkItem(db, item.id))?.state,
    events: (await listWorkItemEventRows(db, item.id, 100)).map((row) => row.event),
    jobs: await listJobs(db),
  };
}

test("Retry after a spent recovery budget restarts the item once", async () => {
  const { state, jobs } = await answerSpentBudget("Retry");
  expect(state).toBe("queued");
  expect(
    jobs.filter((job) => job.queue === JOB_KIND.resume && job.status === "pending"),
  ).toHaveLength(1);
});

test("Stop after a spent recovery budget applies answer_stopped", async () => {
  const { state, events, jobs } = await answerSpentBudget("Stop");
  expect(state).toBe("failed");
  expect(events).toContain("answer_stopped");
  expect(jobs.filter((job) => job.status === "pending")).toEqual([]);
});

test("Retry on another agent starts a fresh run with the selected agent", async () => {
  const { state, jobs } = await answerSpentBudget(RETRY_ANOTHER_AGENT);
  expect(state).toBe("queued");
  expect(
    jobs.find((job) => job.queue === JOB_KIND.resume && job.status === "pending")?.payload,
  ).toMatchObject({ recoveryAgent: "codex", freshRun: true });
});
