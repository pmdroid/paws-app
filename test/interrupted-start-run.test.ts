import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindWorkItemRepository,
  claimNextJob,
  getRun,
  getWorkItem,
  insertQueuedItem,
  insertRun,
  listJobs,
  setCurrentRun,
  setJournalSink,
} from "../src/db";
import { Orchestrator, restart } from "../src/loop";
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

test("a resume cut off by shutdown after its run was created stays claimable", async () => {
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
    const queued = await insertQueuedItem(db, { id: "cut", now: 1_000, sessionKey: "session" });
    await bindWorkItemRepository(db, queued.id, {
      owner: "acme",
      repo: "app",
      remoteUrl: originWithOneCommit(),
    });
    await restart(db, queued, { reason: "answer", body: "Continue.", now: 1_000 });
    expect(await workspaceDispatchPg(db, { now: 1_000 })).toEqual([queued.id]);
    let runId = "";
    const restore = setJournalSink(() => {
      stopping ??= (async () => {
        const run = await insertRun(db, { itemId: queued.id, now: 1_000, status: "active" });
        await setCurrentRun(db, queued.id, run.id);
        runId = run.id;
        await orchestrator.shutdown().catch(() => undefined);
      })();
    });
    try {
      await jobs.tick();
    } finally {
      restore();
    }
    await stopping;
    const item = await getWorkItem(db, queued.id);
    expect(item?.state).toBe("queued");
    const resume = (await listJobs(db)).find((job) => job.queue === JOB_KIND.resume)!;
    expect(resume.status).toBe("pending");
    expect(resume.lastError).toBe("Paws is restarting");
    expect((await getRun(db, runId))?.status).toBe("lost");

    clock.advance(1_000);
    const claimed = await claimNextJob(db, { now: clock.now(), queues: [JOB_KIND.resume] });
    expect(claimed?.id).toBe(resume.id);
  } finally {
    await stopping;
    await close();
  }
});
