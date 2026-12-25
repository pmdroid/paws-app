import { expect, spyOn, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FakeScript } from "../src/acp/testing/script";
import { FakeClock } from "../src/core";
import { JobLoop, listOutbox, OutboxDispatcher } from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator, KEEPALIVE_MS, LINEAR_STALE_MS } from "../src/loop";
import { emptyReview, repoLayout, stateOfPg, tickWithRestartsPg } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { waitFor as waitUntil } from "./wait-for";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

function event(action: "created" | "prompted", signal: string | null): AcceptedLinearEvent {
  return {
    dedupeKey: `${action}:${signal ?? "keepalive"}`,
    deliveryId: null,
    source: "webhook",
    action,
    sessionId: "ses_1",
    issueId: action === "created" ? "iss-keep" : null,
    activityId: action === "prompted" ? "act-1" : null,
    actorId: action === "prompted" ? "human-1" : null,
    body: null,
    signal,
    updatedAtMs: Date.now(),
    payload: "{}",
  };
}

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

test("keepalive stays under Linear's stale window at 25 minutes", () => {
  expect(KEEPALIVE_MS).toBe(25 * 60 * 1000);
  expect(KEEPALIVE_MS).toBeLessThan(LINEAR_STALE_MS);
});

test("the running keepalive names the agent's current plan step, never a bare Working on", async () => {
  const layout = await repoLayout("paws-keepalive-");
  const { db, close } = await tempStore();
  const clock = new FakeClock(Date.now());
  const tracker = createFakeTracker([
    {
      linearIssueId: "iss-keep",
      identifier: "ENG-25",
      title: "Rank runners",
      description: null,
      subIssues: [],
    },
  ]);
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
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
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
  const thoughts = () =>
    tracker.progress.filter((update) => update.kind === "thought").map((update) => update.body);
  const hasPlan = async () =>
    (await listOutbox(db)).some(
      (row) =>
        row.op === "linear.session.plan" &&
        JSON.stringify(row.payload).includes("rank runners by load share"),
    );
  const delivered = (line: string) =>
    waitUntil(
      async () => {
        await orchestrator.flushPosts();
        while ((await outbox.tick()).length > 0) await outbox.idle();
        return thoughts().includes(line);
      },
      { what: `the keepalive "${line}"` },
    );
  let running: Promise<unknown> | undefined;
  try {
    await orchestrator.onLinearEvent(event("created", null));
    running = tickWithRestartsPg(jobs, orchestrator, db);
    await waitUntil(() => ticks.length > 0, {
      timeoutMs: 10_000,
      what: "keepalive callback registration",
    });
    expect(ticks).toHaveLength(1);

    /* Why: Before the agent has a plan, the keepalive would repeat its last post_update line,
     * which the session already shows, so it names the phase instead.
     */
    await waitUntil(() => thoughts().includes("Found the cause in the scheduler."), {
      timeoutMs: 10_000,
      what: "the agent's first update",
    });
    clock.advance(KEEPALIVE_MS);
    ticks[0]!();
    await delivered("Implementing ENG-25.");
    expect(thoughts().slice(-2)).toEqual([
      "Found the cause in the scheduler.",
      "Implementing ENG-25.",
    ]);

    writeFileSync(planned, "go");
    await waitUntil(hasPlan, { timeoutMs: 10_000, what: "the agent's plan" });
    clock.advance(KEEPALIVE_MS);
    ticks[0]!();
    await delivered("Step 3 of 5: rank runners by load share.");
    expect(thoughts().at(-1)).toBe("Step 3 of 5: rank runners by load share.");
    expect(thoughts()).not.toContain("Working on ENG-25.");
    const keepalives = (await listOutbox(db)).filter(
      (row) => row.op === "activity" && row.idempotencyKey.includes(":keep:"),
    );
    expect(keepalives.map((row) => (row.payload as { ephemeral?: boolean }).ephemeral)).toEqual([
      true,
      true,
    ]);

    await orchestrator.onLinearEvent(event("prompted", "stop"));
    writeFileSync(release, "go");
    await running;
    expect(await stateOfPg(db, "ENG-25")).toBe("paused");
  } finally {
    intervalSpy.mockRestore();
    for (const file of [planned, release])
      if (file !== "" && !existsSync(file)) writeFileSync(file, "go");
    try {
      await running;
    } finally {
      await orchestrator.shutdown();
      await close();
      await layout.cleanup();
    }
  }
}, 20_000);
