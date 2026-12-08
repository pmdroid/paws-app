import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindWorkItemRepository,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  setJournalSink,
} from "../src/db";
import { Orchestrator } from "../src/loop";
import { tempHome } from "./helpers";
import { workspaceAdmission, workspaceDispatchPg } from "./fake-workspace";
import { tempStore } from "./pglite";

function originWithOneCommit(): string {
  const work = join(tempHome(), "work");
  const origin = join(tempHome(), "origin.git");
  const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });
  git("init", "-q", "-b", "main", work);
  writeFileSync(join(work, "README.md"), "app\n");
  git("-C", work, "add", ".");
  git(
    "-C",
    work,
    "-c",
    "user.name=Acme",
    "-c",
    "user.email=acme@example.com",
    "commit",
    "-qm",
    "init",
  );
  git("clone", "-q", "--bare", work, origin);
  return origin;
}

test("a start cut off by shutdown before dispatch stays pending for the next Paws", async () => {
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000);
  const jobs = new JobLoop(db, clock);
  let stopping: Promise<void> | null = null;
  const orchestrator: Orchestrator = new Orchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: tempHome(),
    scheduling: async () => ({}),
  });
  try {
    const item = await insertQueuedItem(db, { id: "cut", now: 1_000, sessionKey: "session" });
    await bindWorkItemRepository(db, item.id, {
      owner: "acme",
      repo: "app",
      remoteUrl: originWithOneCommit(),
    });
    expect(await workspaceDispatchPg(db, { now: 1_000 })).toEqual([item.id]);
    const restore = setJournalSink(() => {
      stopping ??= orchestrator.shutdown().catch(() => undefined);
    });
    try {
      await jobs.tick();
    } finally {
      restore();
    }
    await stopping;
    expect((await getWorkItem(db, item.id))?.state).toBe("queued");
    const start = (await listJobs(db)).find((job) => job.queue === JOB_KIND.start)!;
    expect(start.status).toBe("pending");
    expect(start.attempts).toBe(1);
  } finally {
    await stopping;
    await close();
  }
});
