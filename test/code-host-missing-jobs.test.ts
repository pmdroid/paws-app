import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JOB_KIND, systemClock } from "../src/core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  enqueueJob,
  enqueueOutbox,
  getWorkItem,
  insertQueuedItem,
  JobLoop,
  listJobs,
  OutboxDispatcher,
} from "../src/db";
import { attachOrchestrator } from "../src/loop";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const REPOSITORY = { owner: "acme", repo: "app", remoteUrl: "https://github.com/acme/app.git" };

async function pawsWithoutCodeHost() {
  const root = mkdtempSync(join(tmpdir(), "paws-code-host-missing-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const { db, close } = await tempStore();
  cleanups.push(close);
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    ...{ store: db, admission: workspaceAdmission(db), jobs, outbox },
    ...{ pawsRoot: join(root, "paws"), home: join(root, "home"), repositories: [REPOSITORY] },
    githubForRepository: () => null,
    codeHostForRepository: () => {
      throw new Error("No code host is connected.");
    },
    codeHostMissing: true,
  });
  cleanups.push(() => orchestrator.shutdown().catch(() => undefined));
  const item = async (id: string) => {
    await insertQueuedItem(db, { id, sessionKey: `ses-${id}`, now: 1 });
    await bindWorkItemRepository(db, id, REPOSITORY);
  };
  return { db, jobs, outbox, item };
}

const WORK = {
  resume: JOB_KIND.resume,
  reverify: JOB_KIND.reverify,
  merge: JOB_KIND.merge,
  stopped: JOB_KIND.closeStoppedPull,
};

test("work on a repository waits without using its tries while no code host runs", async () => {
  const { db, jobs, item } = await pawsWithoutCodeHost();
  for (const [itemId, queue] of Object.entries(WORK)) {
    await item(itemId);
    await beginImplementRun(db, itemId, 1);
    if (itemId === "stopped") await applyWorkItemEvent(db, itemId, "cancel");
    await enqueueJob(db, { queue, jobKey: `test:${itemId}`, payload: { itemId }, now: 1 });
  }
  const states = () =>
    Promise.all(Object.keys(WORK).map(async (id) => (await getWorkItem(db, id))?.state));
  const mine = async () => (await listJobs(db)).filter(({ jobKey }) => jobKey?.startsWith("test:"));
  const before = await states();

  const from = Date.now();
  await waitFor(async () => {
    await jobs.tick();
    return (await mine()).every(({ runAt }) => runAt > from);
  });

  for (const job of await mine())
    expect(job).toMatchObject({ status: "pending", attempts: 0, lastError: null });
  expect(await states()).toEqual(before);
});

test("a message for GitHub waits without using its tries while no code host runs", async () => {
  const { db, outbox, item } = await pawsWithoutCodeHost();
  await item("item");
  const message = { op: "comment", idempotencyKey: "one", now: 1, maxAttempts: 5 };
  await enqueueOutbox(db, { ...message, target: "github", payload: { itemId: "item" } });

  await outbox.tick();
  await outbox.idle();

  const [row] = await db.run((q) => q.all(q.orm.select().from(q.t.outbox)));
  expect(row).toMatchObject({ status: "pending", attempts: 1, maxAttempts: 6 });
  expect(row!.notBefore).toBeGreaterThan(Date.now());
});
