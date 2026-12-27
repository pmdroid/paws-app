import { attachTestWork, postedTexts, type TestIssue } from "./start-work";
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { RunnerCommandRejectedError, systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, getWorkItem } from "../src/db";
import { tempHome } from "./helpers";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";

const DESCRIPTION = "Fix the failing tar extraction.";

async function harness(reject: () => Error) {
  const home = tempHome();
  const root = join(home, "paws");
  mkdirSync(root);
  const { db, close } = await tempStore();
  const issues: TestIssue[] = [
    {
      mode: "answer",
      id: "issue",
      identifier: "ENG-1",
      title: "Fix the tar extraction",
      description: DESCRIPTION,
    },
  ];
  const turns: string[] = [];
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachTestWork({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    home,
    pawsRoot: root,
    issues,
    launch: () => {
      throw new Error("Remote execution must not launch a local agent");
    },
    remoteExecution: {
      dispatchOnAssignment: true,
      agentForSession: () => {
        throw new Error("This fixture does not request a routing helper");
      },
      agentForItem:
        () =>
        async ({ prompt }) => {
          turns.push(prompt);
          throw reject();
        },
    },
  });
  const { id: itemId } = await orchestrator.startIssue();
  const tick = async () => {
    await db.run((q) =>
      q.exec(q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.status, "pending"))),
    );
    await jobs.tick();
  };
  const errorPosts = async () => (await postedTexts(db, "error")).map(({ body }) => body);
  const done = async () => {
    await orchestrator.shutdown().catch(() => undefined);
    await outbox.idle();
    await close();
  };
  return { db, itemId, turns, tick, errorPosts, done };
}

test("a rejected command fails the item once with the schema reason", async () => {
  const reason =
    "Paws built a work command the runner protocol refuses: prompt: Too big: expected string to have <=65536 characters";
  const h = await harness(() => new RunnerCommandRejectedError(reason));
  try {
    await h.tick();
    await h.tick();
    expect(h.turns).toHaveLength(1);
    expect((await getWorkItem(h.db, h.itemId))?.state).toBe("failed");
    const posts = await h.errorPosts();
    expect(posts).toEqual([reason]);
    expect(posts[0]).not.toContain("attempts");
    expect(posts[0]).not.toContain("No paired runner");
  } finally {
    await h.done();
  }
}, 20_000);

test("a long runner error posts its first 20 lines and the count left out", async () => {
  const runnerError = Array.from(
    { length: 195 },
    (_, line) => `tar: source/file-${line}: Cannot open: Function not implemented`,
  ).join("\n");
  const h = await harness(() => new RunnerCommandRejectedError(runnerError));
  try {
    await h.tick();
    expect((await getWorkItem(h.db, h.itemId))?.state).toBe("failed");
    const [posted] = await h.errorPosts();
    const lines = posted!.split("\n");
    expect(lines).toHaveLength(21);
    expect(lines.slice(0, 20)).toEqual(runnerError.split("\n").slice(0, 20));
    expect(lines[20]).toBe("[175 more lines left out; the full text is in the run's transcript.]");
  } finally {
    await h.done();
  }
}, 20_000);
