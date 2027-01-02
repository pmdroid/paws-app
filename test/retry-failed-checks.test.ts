import { afterEach, expect, test } from "bun:test";
import { evaluate } from "../src/closeout-spec/evaluate/evaluate";
import type { ResolvedVerify } from "../src/closeout-spec/types";
import { verifyItems, type VerifyStages } from "../src/closeout-spec/verify";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  keepVerifyReceiptSteps,
  listCloseoutRecoveries,
  saveCheckpoint,
  verifyReceiptSteps,
} from "../src/db";
import { askCloseoutHelp, questionEffects } from "../src/loop";
import { getQuestion } from "../src/questions";
import { answerPg as answer } from "./questions";
import { tempStore } from "./pglite";

const NOW = 1_700_000_000_000;
const stores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of stores.splice(0)) await close();
});

test("Retry Closeout runs a check of a plugin again at the same commit", async () => {
  const { db, close } = await tempStore();
  stores.push(close);
  const item = await insertQueuedItem(db, { id: "ENG-2", sessionKey: "ses_1", title: "Export" });
  await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "blocking_question");
  await saveCheckpoint(db, item.id, {
    ...{ phase: "awaiting_input", baseSha: "base", wipCommit: "head" },
  });

  /* Why: The same receipts as in `closeoutStages`. The first try fails for a reason outside of the commit. */
  let runs = 0;
  const registry: VerifyStages = {
    receipts: {
      read: (binding) => db.run((q) => verifyReceiptSteps(q, item.id, binding)),
      keep: (binding, receipt) =>
        db.run((q) => keepVerifyReceiptSteps(q, item.id, binding, receipt, NOW)),
    },
    resolve: async () => ({
      ...{ displayName: "Flow", implementationVersion: "1", inputDigests: { scenario: "s" } },
      run: async () =>
        ++runs === 1
          ? { kind: "fail", code: "The test shop timed out" }
          : { kind: "pass", evidence: [] },
    }),
  };
  const check: ResolvedVerify = {
    ...{ id: "shop", stageId: "flow", kind: "verify", gate: "beforePR", config: {} },
  };
  const policy = {
    ...{ source: "repo" as const, entryPath: "policy", digest: "same", files: [], setup: [] },
    items: [check],
  };
  const closeout = async () => {
    const decision = evaluate(policy, [], {
      ...{ base: "base", head: "head", task: "task", gate: "beforePR" },
      candidate: { session: "s", model: "m", provider: "p" },
    });
    await verifyItems(decision, policy, registry, check.id);
    return decision.items[0]!;
  };

  const failed = await closeout();
  expect(failed).toMatchObject({ state: "failed", message: "The test shop timed out" });
  expect(runs).toBe(1);

  /* Why: Paws offers the retry for the code of a check, never for its words. */
  await askCloseoutHelp(
    db,
    "ses_1",
    {
      ...{ itemId: item.id, taskId: item.id, base: "base", head: "head", policyDigest: "same" },
      ...{ failedChecks: ["shop"], retryBaseline: [], summary: "Closeout: rejected" },
    },
    { now: NOW, reason: "blocked_check", checks: [{ ...failed, code: "timed_out" }] },
  );
  const [recovery] = await listCloseoutRecoveries(db, item.id);
  /* Why: Paws itself offers to run Closeout again on this head without the agent. */
  expect((await getQuestion(db, recovery!.questionId))!.options).toEqual(["Retry Closeout"]);
  await answer(
    db,
    {
      ...{ sessionId: "ses_1", deliveryId: "activity:ans", body: "Retry Closeout" },
      ...{ answeredBy: "pascal", now: NOW + 100 },
    },
    questionEffects(db, { now: NOW + 100 }),
  );
  expect((await getWorkItem(db, item.id))?.state).toBe("verifying");

  const retried = await closeout();
  expect(runs).toBe(2);
  expect(retried.state).toBe("passed");
});
