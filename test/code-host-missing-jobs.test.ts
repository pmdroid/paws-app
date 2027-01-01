import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_CODE_HOST, noRepositoryAccess } from "../src/code-host";
import { JOB_KIND, systemClock } from "../src/core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  enqueueJob,
  enqueueOutbox,
  getWorkItem,
  getWorkItemRepository,
  insertQuestionRowSteps,
  insertQueuedItem,
  JobLoop,
  listJobs,
  listWaitsSteps,
  listOpenQuestions,
  listPolicyOutagesSteps,
  prepareShutdown,
  recoverOnStartup,
  saveSchedulerAdmissionSteps,
  OutboxDispatcher,
  type WorkItemRecord,
} from "../src/db";
import { readyValue } from "../src/git";
import { attachOrchestrator } from "../src/loop";
import { parseRepositoryConfig } from "../src/repository-config";
import { answerForFailure } from "../src/runner-bundles";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { jsonValue, seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const REPOSITORY = { owner: "acme", repo: "app", remoteUrl: "https://github.com/acme/app.git" };

const OTHER = { owner: "acme", repo: "docs", remoteUrl: "https://github.com/acme/docs.git" };

async function pawsWithoutCodeHost() {
  const root = mkdtempSync(join(tmpdir(), "paws-code-host-missing-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const { db, close } = await tempStore();
  cleanups.push(close);
  const reads: string[] = [];
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    ...{ store: db, admission: workspaceAdmission(db), jobs, outbox },
    ...{
      pawsRoot: join(root, "paws"),
      home: join(root, "home"),
      repositories: [REPOSITORY, OTHER],
    },
    repositoryAccess: async () => {
      throw new Error(NO_CODE_HOST);
    },
    readRepositoryConfig: async () => {
      reads.push("read");
      return parseRepositoryConfig("version: 2");
    },
    githubForRepository: () => null,
    codeHostForRepository: () => {
      throw new Error(NO_CODE_HOST);
    },
    codeHostMissing: true,
  });
  cleanups.push(() => orchestrator.shutdown().catch(() => undefined));
  const item = async (id: string) => {
    await insertQueuedItem(db, { id, sessionKey: `ses-${id}`, now: 1 });
    await bindWorkItemRepository(db, id, REPOSITORY);
  };
  return { db, jobs, outbox, orchestrator, reads, item };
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

test("a reverify on a remote repository records the missing code host", async () => {
  const { db, jobs, item } = await pawsWithoutCodeHost();
  await item("check");
  await beginImplementRun(db, "check", 1);
  await applyWorkItemEvent(db, "check", "turn_ended", { now: 2 });
  await enqueueJob(db, { queue: JOB_KIND.reverify, payload: { itemId: "check" }, now: 3 });
  await jobs.tick([JOB_KIND.reverify]);
  expect(await db.run((q) => listWaitsSteps(q, ["check"]))).toMatchObject([
    { reason: "github_missing" },
  ]);
});

test("work that waited for the plugin goes on at the next restart without a question", async () => {
  const { db, jobs, item } = await pawsWithoutCodeHost();
  await item("item");
  await beginImplementRun(db, "item", 1);
  await prepareShutdown(db);
  await recoverOnStartup(db);
  const resume = async () => (await listJobs(db)).filter(({ status }) => status === "pending");
  const from = Date.now();
  await waitFor(async () => {
    await jobs.tick();
    return (await resume()).some(({ runAt }) => runAt > from);
  });

  await prepareShutdown(db);

  expect(await recoverOnStartup(db)).toMatchObject([{ type: "resume" }]);
  expect(await listOpenQuestions(db)).toEqual([]);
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

test("work whose repository was chosen from a question waits for the code host", async () => {
  const { db, jobs } = await pawsWithoutCodeHost();
  await insertQueuedItem(db, { id: "asked", sessionKey: "ses-asked", now: 1 });
  await db.run(function* (q) {
    yield* insertQuestionRowSteps(q, {
      ...{ id: "question", itemId: "asked", runId: null, sessionId: "ses-asked" },
      ...{ kind: "repository", reason: "repository", body: "Which repository?" },
      ...{ context: null, options: null, status: "open", createdAt: 1 },
    });
    yield* q.exec(
      q.orm.insert(q.t.workItemRepositoryQuestion).values({
        ...{ itemId: "asked", questionId: "question" },
        candidates: jsonValue(q, [REPOSITORY, OTHER]),
      }),
    );
  });
  await seed(db, (q) => q.orm.update(q.t.question).set({ status: "answered", answer: "docs" }));
  const from = Date.now();
  const payload = { itemId: "asked" };
  const jobId = await enqueueJob(db, {
    queue: JOB_KIND.start,
    jobKey: "test:asked",
    payload,
    now: 1,
  });
  await db.run((q) =>
    saveSchedulerAdmissionSteps(q, { itemId: "asked", jobId, repositoryKey: "", now: 1 }),
  );

  const mine = async () => (await listJobs(db)).find(({ jobKey }) => jobKey === "test:asked");
  await waitFor(async () => {
    await jobs.tick();
    return (await mine())!.runAt > from;
  });

  expect(await mine()).toMatchObject({ status: "pending", attempts: 0, lastError: null });
  expect(await getWorkItemRepository(db, "asked")).toMatchObject({ owner: "acme", repo: "docs" });
  expect((await getWorkItem(db, "asked"))?.state).toBe("queued");
});

test("nobody is asked to fix a settings file that no code host can read", async () => {
  const { db, orchestrator, reads, item } = await pawsWithoutCodeHost();
  await item("item");
  const internal = orchestrator as unknown as {
    readRepositoryAdmission(item: WorkItemRecord): Promise<void>;
  };
  await internal.readRepositoryAdmission((await getWorkItem(db, "item"))!);
  expect(reads).toEqual([]);
  expect(await db.run((q) => listPolicyOutagesSteps(q))).toEqual([]);
});

test("finished work is pushed later when no code host runs", async () => {
  const refused = await noRepositoryAccess
    .gitAccess("acme/app", "write")
    .then(readyValue)
    .catch((error: unknown) => answerForFailure(error, 9));
  expect(refused).toMatchObject({ counted: false });
});
