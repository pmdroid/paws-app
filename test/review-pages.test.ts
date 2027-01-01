import { afterEach, expect, test } from "bun:test";
import {
  getWorkItem,
  insertRun,
  startExecutionSteps,
  startUsagePause,
  upsertCloseoutStep,
  type CloseoutStepWrite,
} from "../src/db";
import { emptyCloseoutView, shownAttempt } from "../src/dashboard/src/client/closeout";
import { issueViewChecks } from "../src/dashboard/src/client/issue-view-checks";
import { createLiveStatusProvider } from "../src/dashboard/src/live/provider";
import { reviewPlane, type Fixture } from "./review-plane";
import { BASE, HEAD, workExecutionFixture } from "./work-execution-fixture";

const open: Fixture[] = [];
afterEach(async () => {
  for (const f of open.splice(0)) await f.close();
});

async function reviewed(...reviewers: string[]) {
  const f = await workExecutionFixture();
  open.push(f);
  await f.addAgent("claude");
  const at = reviewPlane(f, "one");
  const identity = {
    ...{ taskId: f.item.id, base: BASE, head: HEAD, policyDigest: "p" },
    policyPath: ".agents/closeout.yaml",
  };
  const step = (id: string, state: CloseoutStepWrite["state"]) =>
    upsertCloseoutStep(
      f.db,
      f.item.id,
      identity,
      {
        cause: state === "running" ? "progress" : "result",
        ...{ id, kind: "review", state, command: "", detail: null, attempt: 1 },
        ...{ timeoutSeconds: null, startedAt: f.clock.now(), finishedAt: null, exitCode: null },
        ...{ timedOut: false, timeoutReason: null, truncated: false, logPath: null },
        ...{ evidencePath: null, findings: null, ordinal: reviewers.indexOf(id) },
      },
      f.clock.now(),
    );
  for (const id of reviewers) await step(id, "running");
  const provider = createLiveStatusProvider(f.db, { now: () => new Date(f.clock.now()) });
  return {
    ...{ f, at, step, provider },
    async page() {
      const detail = (await provider.issue(f.item.id))!;
      const checks = Object.fromEntries(
        detail.verdicts[0]!.checks.map((check) => [check.id, check]),
      );
      return { detail, checks, run: detail.runs[0]! };
    },
  };
}

const usage = (amount: number) => ({
  usage: {
    sessionId: `s-${amount}`,
    tokens: { input: 60, output: 40, total: 100 },
    cost: { amount, currency: "USD" },
  },
});

test("the page shows which of two reviews runs now, and where", async () => {
  const { f, at, page } = await reviewed("first", "security");
  await at.look({ itemId: "security" });
  const waiting = await page();
  expect(waiting.checks.security).toMatchObject({ runner: null });
  expect(waiting.checks.security).not.toHaveProperty("runId");

  const command = await at.sent();
  const { checks, run } = await page();
  expect(checks.security).toMatchObject({ runner: "vm", runId: command.runId });
  expect(checks.first).toMatchObject({ runner: null });
  expect(checks.first).not.toHaveProperty("runId");
  expect(run.attempts).toEqual([f.run.id]);
  expect(run.activity.map(({ text }) => text)).toContain("Review security started with Claude.");
});

test("a finished review keeps its own run, and its cost counts for the item", async () => {
  const { f, at, step, page } = await reviewed("first", "security");
  const runs: Record<string, string> = {};
  for (const [index, itemId] of ["first", "security"].entries()) {
    await at.look({ itemId });
    const command = await at.sent();
    runs[itemId] = command.runId;
    await at.answer(command, usage(index + 1));
    await step(itemId, "passed");
    f.clock.advance(1_000);
  }
  const { detail, checks, run } = await page();
  for (const id of ["first", "security"]) {
    expect(checks[id]).toMatchObject({ runId: runs[id] });
    const view = emptyCloseoutView();
    const verdict = detail.verdicts[0]!;
    view.issueCheck = { [`${verdict.itemId}\n${shownAttempt(verdict, view).number}`]: id };
    expect(issueViewChecks(verdict, view, null, detail.generatedAt, true)).toContain(
      `/runs/${runs[id]}/transcript"`,
    );
  }
  expect(checks.first).not.toHaveProperty("runner");
  expect(run).toMatchObject({ id: f.run.id, attempts: [f.run.id], agent: "cursor" });
  expect(run.activity.filter(({ text }) => text.startsWith("Review "))).toHaveLength(2);
  expect(detail.timeCost!.issue.agent).toMatchObject({
    records: 2,
    amounts: [{ micros: 3_000_000 }],
  });
});

test("the pages follow the open turn, not the link to a run", async () => {
  const { f, provider } = await reviewed();
  const { id: turn } = await insertRun(f.db, { itemId: f.item.id, now: f.clock.now() });
  const now = f.clock.now();
  await f.db.transaction(function* (q) {
    const executionId = yield* startExecutionSteps(
      q,
      {
        ...{ workspaceId: f.workspaceId, team: "team", kind: "runner", key: `turn:${f.item.id}` },
        ...{ input: { runId: turn }, changes: false, allowedBy: null, limitMs: 1 },
      },
      now,
    );
    yield* q.exec(
      q.orm
        .insert(q.t.workExecution)
        .values({ executionId, itemId: f.item.id, purpose: "implement", base: BASE }),
    );
  });
  const resetsAt = now + 60_000;
  await startUsagePause(f.db, {
    ...{ runId: turn, itemId: f.item.id, runnerId: f.runnerId, agent: "claude" },
    ...{ pausedAt: now, resetsAt, resumeAt: resetsAt },
  });
  expect((await getWorkItem(f.db, f.item.id))!.currentRunId).toBe(f.run.id);
  const { issues } = (await provider.overview())!;
  expect(issues[0]!.run!.usagePause).toMatchObject({ agent: "Claude" });
  expect((await provider.issue(f.item.id))!.issue.usageWait).toMatchObject({ agent: "Claude" });
});
