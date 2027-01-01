import { expect, spyOn, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FakeScript } from "../src/acp/testing/script";
import { FakeClock } from "../src/core";
import { getWorkItem, JobLoop, listOutbox, OutboxDispatcher } from "../src/db";
import { sessionTimelineSteps } from "../src/dashboard/src/live/session";
import { KEEPALIVE_MS, LINEAR_STALE_MS } from "../src/loop";
import { createLinearSessionProgress } from "../src/loop/session-progress";
import { attachTestWork, postedTexts, testIssue } from "./start-work";
import { emptyReview, repoLayout, stateOfPg, tickWithRestartsPg } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { waitFor as waitUntil } from "./wait-for";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

function waitFor(file: string): FakeScript["steps"][number] {
  return {
    type: "terminal",
    command: "bun",
    args: [
      "-e",
      `while (!(await Bun.file(${JSON.stringify(file)}).exists())) await Bun.sleep(10);`,
    ],
  };
}

test("keepalive runs every 25 minutes, under the 30 minute stale window", () => {
  expect(KEEPALIVE_MS).toBe(25 * 60 * 1000);
  expect(KEEPALIVE_MS).toBeLessThan(LINEAR_STALE_MS);
});

test("the running keepalive names the agent's current plan step and leaves no line on the session page", async () => {
  const layout = await repoLayout("paws-keepalive-");
  const { db, close } = await tempStore();
  const clock = new FakeClock(Date.now());
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  let planned = "";
  let release = "";
  const ticks: (() => void)[] = [];
  const interval = globalThis.setInterval;
  const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((
    handler: () => void,
    delay?: number,
  ) => {
    if (delay === KEEPALIVE_MS) ticks.push(handler);
    return interval(handler, delay);
  }) as typeof setInterval);
  const orchestrator = attachTestWork({
    issues: [testIssue("ENG-25", { title: "Rank runners" })],
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    launch(input) {
      const scriptPath = path.join(layout.root, `keep-${input.purpose}-${input.role}.json`);
      const model = input.role === "reviewer" ? "test-codex-model" : "test-claude-model";
      if (input.purpose !== "implement") {
        const script = input.purpose === "review" ? emptyReview() : { steps: [{ type: "end" }] };
        writeFileSync(scriptPath, JSON.stringify({ ...script, model }));
        return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
      }
      planned = path.join(input.worktree, "planned");
      release = path.join(input.worktree, "release");
      const script: FakeScript = {
        model,
        steps: [
          { type: "post_update", text: "Found the cause in the scheduler." },
          waitFor(planned),
          {
            type: "update",
            update: {
              sessionUpdate: "plan",
              entries: [
                { content: "Read the scheduler", priority: "medium", status: "completed" },
                { content: "Add coverage", priority: "medium", status: "completed" },
                { content: "rank runners by load share", priority: "high", status: "in_progress" },
                { content: "Wire the setting", priority: "medium", status: "pending" },
                { content: "Document it", priority: "low", status: "pending" },
              ],
            },
          },
          waitFor(release),
          { type: "end" },
        ],
      };
      writeFileSync(scriptPath, JSON.stringify(script));
      return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
    },
  });
  const thoughts = async () => (await postedTexts(db, "thought")).map(({ body }) => body);
  const hasPlan = async () =>
    (await listOutbox(db)).some(
      (row) =>
        row.op === "linear.session.plan" &&
        JSON.stringify(row.payload).includes("rank runners by load share"),
    );
  let running: Promise<unknown> | undefined;
  try {
    const item = await orchestrator.startIssue();
    const line = async () =>
      (
        await createLinearSessionProgress(db, item.sessionId!, item.key, () => clock.now(), item.id)
      ).keepalive(null);
    running = tickWithRestartsPg(jobs, orchestrator, db);
    await waitUntil(() => ticks.length > 0, { timeoutMs: 10_000, what: "the keepalive timer" });
    expect(ticks).toHaveLength(1);
    await waitUntil(async () => (await thoughts()).includes("Found the cause in the scheduler."), {
      timeoutMs: 10_000,
      what: "the agent's first update",
    });
    const shown = await postedTexts(db);
    // Why: The page keeps an agent's update by its source key, so this reads the key that a real update is stored with.
    const record = (await getWorkItem(db, item.id))!;
    const page = await db.run((q) =>
      sessionTimelineSteps(q, { ...record, linearIssueId: "issue-25" }),
    );
    expect(page.activities.map((entry) => entry.body)).toEqual([
      "Found the cause in the scheduler.",
    ]);
    // Invariant: The page also reads the activity rows of the outbox, so the same update there would show twice.
    expect(
      (await listOutbox(db)).filter(
        (row) => row.op === "activity" && JSON.stringify(row.payload).includes("Found the cause"),
      ),
    ).toEqual([]);
    expect(await line()).toBe("Implementing ENG-25.");
    clock.advance(KEEPALIVE_MS);
    ticks[0]!();
    await orchestrator.flushPosts();

    writeFileSync(planned, "go");
    await waitUntil(hasPlan, { timeoutMs: 10_000, what: "the agent's plan" });
    expect(await line()).toBe("Step 3 of 5: rank runners by load share.");
    clock.advance(KEEPALIVE_MS);
    ticks[0]!();
    await orchestrator.flushPosts();
    /* Why: A keepalive only says that work goes on, so the session page keeps no line for it. */
    expect(await postedTexts(db)).toEqual(shown);

    expect(await orchestrator.pauseItem(item.id)).toBe(true);
    writeFileSync(release, "go");
    await running;
    expect(await stateOfPg(db, "ENG-25")).toBe("paused");
  } finally {
    for (const file of [planned, release])
      if (file !== "" && !existsSync(file)) writeFileSync(file, "go");
    await running;
    await orchestrator.shutdown();
    intervalSpy.mockRestore();
    await close();
    await layout.cleanup();
  }
}, 20_000);
