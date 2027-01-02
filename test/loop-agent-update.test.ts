import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FakeScript } from "../src/acp/testing/script";
import { FakeClock } from "../src/core";
import { agentList } from "./status-world";
import {
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  JobLoop,
  listOutbox,
  OutboxDispatcher,
} from "../src/db";
import { sessionTimelineSteps } from "../src/dashboard/src/live/session";
import { attachTestWork, postedTexts, testIssue } from "./start-work";
import { emptyReview, repoLayout, stateOfPg, tickWithRestartsPg } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { waitFor as waitUntil } from "./wait-for";

const waitForModule = new URL("./wait-for.ts", import.meta.url).pathname;
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

function waitFor(file: string): FakeScript["steps"][number] {
  return {
    type: "terminal",
    command: "bun",
    args: [
      "-e",
      `const { waitFor } = await import(${JSON.stringify(waitForModule)});
       await waitFor(() => Bun.file(${JSON.stringify(file)}).exists(), { timeoutMs: 60_000 });`,
    ],
  };
}

test("the agent's update shows once on the page, and its list is saved", async () => {
  const layout = await repoLayout("paws-agent-update-");
  const { db, close } = await tempStore();
  const clock = new FakeClock(Date.now());
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  let planned = "";
  let release = "";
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
  let running: Promise<unknown> | undefined;
  try {
    const item = await orchestrator.startIssue();
    const hasPlan = async () =>
      (await agentList(db, item)).some(({ content }) => content === "rank runners by load share");
    running = tickWithRestartsPg(jobs, orchestrator, db);
    await waitUntil(async () => (await thoughts()).includes("Found the cause in the scheduler."), {
      timeoutMs: 10_000,
      what: "the agent's first update",
    });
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
    writeFileSync(planned, "go");
    await waitUntil(hasPlan, { timeoutMs: 10_000, what: "the agent's plan" });
    expect(await orchestrator.pauseItem(item.id)).toBe(true);
    writeFileSync(release, "go");
    await running;
    expect(await stateOfPg(db, "ENG-25")).toBe("paused");
  } finally {
    for (const file of [planned, release])
      if (file !== "" && !existsSync(file)) writeFileSync(file, "go");
    await running;
    await orchestrator.shutdown();
    await close();
    await layout.cleanup();
  }
}, 20_000);

test("reviewer progress is recorded as a Paws notice before it reaches the transcript", async () => {
  const layout = await repoLayout("paws-review-progress-");
  const { db, close } = await tempStore();
  const clock = new FakeClock(Date.now());
  const orchestrator = attachTestWork({
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
  });
  try {
    const queued = await insertQueuedItem(db, { now: clock.now() });
    const { item, run } = await beginImplementRun(db, queued.id, clock.now());
    const body = "Running the selected reviewer.";
    await orchestrator.reviewerEvents.progress(
      { itemId: item.id, purpose: "review", runId: run.id, generation: 1, sequence: 1 },
      body,
    );
    const page = await db.run((q) =>
      sessionTimelineSteps(q, { ...item, linearIssueId: null, sessionKey: null }),
    );
    expect(page.activities).toHaveLength(1);
    expect(page.activities[0]).toMatchObject({ body, kind: "thought", pawsUpdate: true });
  } finally {
    await orchestrator.shutdown();
    await close();
    await layout.cleanup();
  }
}, 20_000);
