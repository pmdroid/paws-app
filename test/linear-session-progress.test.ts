import { expect, test } from "bun:test";
import type { SessionPlanStep } from "../src/core";
import { enqueueOutboxOnce, sessionMirrorEventsSteps } from "../src/db";
import { createAcpActivityReporter, createLinearSessionProgress } from "../src/loop";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { startTestWork, testIssue } from "./start-work";

const HOST = {
  verify: "Verify changes",
  open: "Open pull request",
  ci: "Wait for GitHub CI",
  merge: "Merge verified changes",
};
const PENDING = Object.values(HOST).map((content) => ({ content, status: "pending" as const }));

/* Why: Work from a tracker that shows the session: what the plan and the title read there, in order. */
async function shown(key = "ENG-1") {
  const { db, close } = await tempStore();
  await seed(db, (q) =>
    q.orm.insert(q.t.sessionMirrorProvider).values({ provider: "tracker", updatedAt: 1 }),
  );
  const item = await startTestWork(db, testIssue(key));
  const events = (kind: "plan" | "summary") =>
    db.run(function* (q) {
      return (yield* sessionMirrorEventsSteps(q, item.sessionId)).filter(
        (event) => event.kind === kind,
      );
    });
  const plans = async () =>
    (await events("plan")).map((event) => (event.payload as { steps: SessionPlanStep[] }).steps);
  const titles = async () =>
    (await events("summary")).map((event) => (event.payload as { body: string }).body);
  return {
    [Symbol.asyncDispose]: close,
    item,
    progress: () => createLinearSessionProgress(db, item.sessionId, item.key, Date.now, item.id),
    plans,
    titles,
    forgetOutbox: () => seed(db, (q) => q.orm.delete(q.t.outbox)),
    plan: async () => (await plans()).at(-1),
    title: async () => (await titles()).at(-1),
    openedPullRequest: () =>
      enqueueOutboxOnce(db, {
        target: "linear",
        op: "activity",
        orderingKey: item.sessionId,
        delivery: "ordered",
        idempotencyKey: `pull-request-ready:${item.id}:0`,
        about: "ready",
        payload: {
          sessionId: item.sessionId,
          itemId: item.id,
          kind: "response",
          body: "Opened PR #1",
        },
      }),
  };
}

test("ACP plans preserve status and append host verification and publication steps", async () => {
  await using f = await shown();
  const progress = await f.progress();
  const saved = Promise.withResolvers<void>();
  const reporter = createAcpActivityReporter(
    () => {},
    (steps) => void progress.plan(steps).then(saved.resolve, saved.reject),
  );
  reporter.onEvent({
    type: "session_update",
    sessionId: "acp",
    update: {
      sessionUpdate: "plan",
      entries: [
        { content: "Read export code", status: "completed", priority: "medium" },
        { content: "Implement CSV", status: "in_progress", priority: "high" },
        { content: "Add coverage", status: "pending", priority: "medium" },
      ],
    },
  });
  await saved.promise;
  expect(await f.plan()).toEqual([
    { content: "Read export code", status: "completed" },
    { content: "Implement CSV", status: "inProgress" },
    { content: "Add coverage", status: "pending" },
    ...PENDING,
  ]);
  const recovered = await f.progress();
  await recovered.phase("verifying");
  expect((await f.plan())?.[3]).toEqual({ content: HOST.verify, status: "inProgress" });
  await recovered.phase("completed");
  expect((await f.plan())?.every((step) => step.status === "completed")).toBe(true);
  expect(await f.title()).toBe("ENG-1: completed");
});

test("a session flapping between phases never takes back a completed step", async () => {
  await using f = await shown();
  const progress = await f.progress();
  for (let round = 0; round < 3; round++)
    for (const phase of ["verifying", "publishing", "merging"] as const)
      await progress.phase(phase);
  const plans = await f.plans();
  expect(plans.length).toBeGreaterThan(1);
  for (const [index, plan] of plans.slice(1).entries())
    for (const [position, step] of plans[index]!.entries())
      if (step.status === "completed") expect(plan[position]?.status).toBe("completed");
});

test("repeated phases, plans and titles show once", async () => {
  await using f = await shown("PAS-1");
  const plan = [
    { content: "Read the scheduler", status: "completed" as const },
    { content: "Rank runners by load share", status: "inProgress" as const },
  ];
  await (await f.progress()).plan(plan);
  for (let round = 0; round < 3; round++) {
    const progress = await f.progress();
    await progress.phase("implementing");
    await progress.plan(plan.map((step) => ({ ...step })));
    await progress.phase("implementing");
  }
  for (let round = 0; round < 3; round++) await (await f.progress()).status("PAS-1: CI running");
  expect(await f.titles()).toEqual(["PAS-1: implementing", "PAS-1: CI running"]);
  expect(await f.plans()).toEqual([[...plan, ...PENDING]]);
});

test("a plan step status change replaces the plan and an unchanged step does not", async () => {
  await using f = await shown("PAS-1");
  const progress = await f.progress();
  await progress.plan([{ content: "Rank runners", status: "inProgress" }]);
  await progress.plan([{ content: "Rank runners", status: "inProgress" }]);
  await progress.plan([{ content: "Rank runners", status: "completed" }]);
  expect((await f.plans()).map((plan) => plan[0]?.status)).toEqual(["inProgress", "completed"]);
});

test("work starts its own plan without requiring an ACP plan event", async () => {
  await using f = await shown("ENG-2");
  await (await f.progress()).phase("implementing");
  expect(await f.plan()).toEqual(PENDING);
});

test("plan advancement preserves canceled steps across reporter reconstruction", async () => {
  await using f = await shown();
  await (
    await f.progress()
  ).plan([
    { content: "Discarded approach", status: "canceled" },
    { content: "Chosen approach", status: "pending" },
  ]);
  await (await f.progress()).phase("verifying");
  expect((await f.plan())?.slice(0, 2)).toEqual([
    { content: "Discarded approach", status: "canceled" },
    { content: "Chosen approach", status: "completed" },
  ]);
});

test("post-PR reconstruction refuses backwards phases and appends rebase verification", async () => {
  await using f = await shown();
  await (await f.progress()).phase("merging");
  await f.openedPullRequest();
  const recovered = await f.progress();
  await recovered.phase("implementing");
  await recovered.phase("fixing");
  expect(await f.title()).toBe("ENG-1: merging");
  await recovered.phase("verifying");
  expect(await f.plan()).toEqual([
    { content: HOST.verify, status: "completed" },
    { content: HOST.open, status: "completed" },
    { content: HOST.ci, status: "completed" },
    { content: HOST.merge, status: "inProgress" },
    { content: "Re-verify after rebase", status: "inProgress" },
  ]);
  expect(await f.title()).toBe("ENG-1: merging");
  await recovered.status("ENG-1: second in queue behind ENG-2");
  await (await f.progress()).phase("implementing");
  expect(await f.title()).toBe("ENG-1: second in queue behind ENG-2");
});

test.each([
  ["findings", "Fix Closeout findings (2 of 3)", 3],
  ["findings", "Fix Closeout findings (2 of 5)", 5],
  ["ci", "Fix CI", 3],
  ["review", "Fix review findings", 3],
  ["conflict", "Fix merge conflicts", 3],
] as const)("%s restarts append one durable reason-named step", async (reason, content, limit) => {
  await using f = await shown();
  await (await f.progress()).phase("merging");
  await f.openedPullRequest();
  await (await f.progress()).restart(reason, 2, 10, limit);
  await (await f.progress()).restart(reason, 2, 10, limit);
  const plan = await f.plan();
  expect(plan?.filter((step) => step.content === content)).toEqual([
    { content, status: "inProgress" },
  ]);
  expect(plan?.slice(0, 2).map((step) => step.status)).toEqual(["completed", "completed"]);
});

test("a captured plan callback preserves milestones completed by a newer reporter", async () => {
  await using f = await shown();
  const captured = await f.progress();
  await captured.phase("implementing");
  await (await f.progress()).phase("merging");
  await f.openedPullRequest();
  await captured.plan([{ content: "Repair CI", status: "inProgress" }]);
  const plan = await f.plan();
  for (const content of [HOST.verify, HOST.open])
    expect(plan?.find((step) => step.content === content)?.status).toBe("completed");
  await (await f.progress()).restart("ci", 1, 10);
  await captured.plan([{ content: "Repair CI", status: "completed" }]);
  await (await f.progress()).restart("ci", 1, 10);
  expect((await f.plan())?.filter((step) => step.content === "Fix CI")).toHaveLength(1);
});

test("successive restart rounds preserve their newest identity across captured callbacks", async () => {
  await using f = await shown();
  const captured = await f.progress();
  await captured.phase("merging");
  await f.openedPullRequest();
  await (await f.progress()).restart("ci", 1, 10);
  await (await f.progress()).restart("ci", 2, 20);
  await captured.plan([]);
  await (await f.progress()).restart("ci", 2, 20);
  expect((await f.plan())?.filter((step) => step.content === "Fix CI")).toEqual([
    { content: "Fix CI", status: "completed" },
    { content: "Fix CI", status: "inProgress" },
  ]);
});

test("a waiting item leads its plan with a Wait step that completes when it starts", async () => {
  await using f = await shown("PAS-619");
  const behind = ["Wait for PAS-618", "PAS-619: waiting for PAS-618"] as const;
  await (await f.progress()).wait(...behind);
  expect(await f.title()).toBe("PAS-619: waiting for PAS-618");
  expect(await f.plan()).toEqual([{ content: behind[0], status: "inProgress" }, ...PENDING]);
  await (await f.progress()).wait(...behind);
  await (await f.progress()).wait("Wait for a runner", "PAS-619: 2nd in line for a runner");
  expect((await f.plan())?.slice(0, 2)).toEqual([
    { content: "Wait for PAS-618", status: "completed" },
    { content: "Wait for a runner", status: "inProgress" },
  ]);
  const run = await f.progress();
  await run.phase("implementing");
  await run.plan([{ content: "Rank runners", status: "inProgress" }]);
  expect(await f.plan()).toEqual([
    { content: "Wait for PAS-618", status: "completed" },
    { content: "Wait for a runner", status: "completed" },
    { content: "Rank runners", status: "inProgress" },
    ...PENDING,
  ]);
  expect(await f.title()).toBe("PAS-619: implementing");
});

test("a restarted item waiting for a runner shows its appended step, once, not a Wait step", async () => {
  await using f = await shown("PAS-7");
  await (await f.progress()).phase("verifying");
  const waiting = await f.progress();
  await waiting.restart("findings", 1, 12, 3);
  await waiting.status("PAS-7: waiting for a runner to fix Closeout findings (1 of 3)");
  expect(await f.title()).toBe("PAS-7: waiting for a runner to fix Closeout findings (1 of 3)");
  await (await f.progress()).restart("findings", 1, 12, 3);
  const plan = (await f.plan()) ?? [];
  expect(plan.filter((step) => step.content.startsWith("Fix Closeout findings"))).toEqual([
    { content: "Fix Closeout findings (1 of 3)", status: "inProgress" },
  ]);
  expect(plan.some((step) => step.content === "Wait for a runner")).toBe(false);
});

test("the keepalive names the current agent step, else the last line, else the phase", async () => {
  await using f = await shown("PAS-1");
  const progress = await f.progress();
  await progress.phase("implementing");
  expect(await progress.keepalive(null)).toBe("Implementing PAS-1.");
  expect(await progress.keepalive("Found the cause in the scheduler.")).toBe(
    "Found the cause in the scheduler.",
  );
  await progress.plan([
    { content: "Read the scheduler", status: "completed" },
    { content: "Add coverage", status: "completed" },
    { content: "rank runners by load share", status: "inProgress" },
    { content: "Wire the setting", status: "pending" },
    { content: "Document it", status: "pending" },
  ]);
  expect(await progress.keepalive("Found the cause.")).toBe(
    "Step 3 of 5: rank runners by load share.",
  );
  expect(await (await f.progress()).keepalive(null)).toBe(
    "Step 3 of 5: rank runners by load share.",
  );
  await progress.plan([
    { content: "Read the scheduler", status: "completed" },
    { content: "Wire the setting", status: "pending" },
  ]);
  expect(await progress.keepalive(null)).toBe("Step 2 of 2: Wire the setting.");
  await progress.phase("verifying");
  expect(await progress.keepalive(null)).toBe("Verifying PAS-1.");
});

test("repeated merge wakes on a published pull request keep a stable title and plan", async () => {
  await using f = await shown();
  await (await f.progress()).phase("verifying");
  await (await f.progress()).phase("publishing");
  await f.openedPullRequest();
  await (await f.progress()).phase("merging");
  expect(await f.title()).toBe("ENG-1: waiting to merge");
  const before = (await f.plans()).length;
  for (let wake = 0; wake < 10; wake++) await (await f.progress()).reach("merging");
  expect(await f.titles()).toEqual([
    "ENG-1: verifying",
    "ENG-1: publishing",
    "ENG-1: waiting to merge",
  ]);
  expect(await f.plans()).toHaveLength(before);
  expect(await (await f.progress()).keepalive(null)).toBe("Merging ENG-1.");

  await (await f.progress()).mergeStatus("CI 4 of 6 done", "ci");
  expect(await f.plan()).toEqual([
    { content: HOST.verify, status: "completed" },
    { content: HOST.open, status: "completed" },
    { content: HOST.ci, status: "inProgress" },
    { content: HOST.merge, status: "pending" },
  ]);
  expect(await f.title()).toBe("ENG-1: waiting for GitHub CI");
  await (await f.progress()).reach("merging");
  await (await f.progress()).mergeStatus("CI 5 of 6 done", "ci");
  expect(await f.plans()).toHaveLength(before + 1);
  await (await f.progress()).mergeStatus("Waiting behind ENG-2", "ahead");
  expect((await f.plan())?.slice(-2)).toEqual([
    { content: HOST.ci, status: "completed" },
    { content: HOST.merge, status: "inProgress" },
  ]);
  expect(await f.title()).toBe("ENG-1: waiting to merge");
});

test("a new head on a published pull request updates it without regressing the phase", async () => {
  await using f = await shown();
  await (await f.progress()).phase("merging");
  await f.openedPullRequest();
  await (await f.progress()).restart("ci", 1, 10);
  expect(await f.title()).toBe("ENG-1: fixing CI");
  await (await f.progress()).phase("verifying");
  await (await f.progress()).phase("publishing");
  expect(await f.title()).toBe("ENG-1: fixing CI");
  expect((await f.plan())?.at(-1)).toEqual({ content: "Verify fixes", status: "inProgress" });
  expect(await (await f.progress()).keepalive(null)).toBe("Merging ENG-1.");
  await (await f.progress()).mergeStatus("Checks running on the fixed head", "ci");
  expect(await f.titles()).not.toContain("ENG-1: updating the pull request");
  expect(await f.title()).toBe("ENG-1: waiting for GitHub CI");
  expect((await f.plan())?.slice(2)).toEqual([
    { content: HOST.ci, status: "inProgress" },
    { content: HOST.merge, status: "pending" },
    { content: "Fix CI", status: "completed" },
    { content: "Verify fixes", status: "completed" },
  ]);
  await (await f.progress()).phase("completed");
  expect(await f.title()).toBe("ENG-1: merged");
  await (await f.progress()).reach("merging");
  expect(await f.title()).toBe("ENG-1: merged");
});

test("reconstruction reaches merging once and a stale reporter repeats nothing", async () => {
  await using f = await shown();
  await (await f.progress()).phase("publishing");
  await f.openedPullRequest();
  const captured = await f.progress();
  await (await f.progress()).reach("merging");
  expect(await f.title()).toBe("ENG-1: waiting to merge");
  const [plans, titles] = [await f.plans(), await f.titles()];
  await (await f.progress()).reach("merging");
  await captured.reach("merging");
  await captured.phase("publishing");
  expect(await f.plans()).toEqual(plans);
  expect(await f.titles()).toEqual(titles);
});

test("a restart shows the same plan, also when nothing of it was sent", async () => {
  await using f = await shown();
  const steps: SessionPlanStep[] = [
    { content: "Read export code", status: "completed" },
    { content: "Implement CSV", status: "inProgress" },
  ];
  const before = await f.progress();
  await before.wait("Wait for a runner", "ENG-1: waiting for a runner");
  await before.plan(steps);
  const plan = await f.plan();
  expect(plan).toEqual([
    { content: "Wait for a runner", status: "completed" },
    ...steps,
    { content: HOST.verify, status: "pending" },
    ...PENDING.slice(1),
  ]);
  await f.forgetOutbox();
  const after = await f.progress();
  expect(await after.keepalive(null)).toBe("Step 2 of 2: Implement CSV.");
  await after.phase("implementing");
  expect(await f.plan()).toEqual(plan);
  await after.phase("verifying");
  expect((await f.plan())?.slice(0, 3)).toEqual([
    { content: "Wait for a runner", status: "completed" },
    ...steps.map((step) => ({ ...step, status: "completed" as const })),
  ]);
});
