import { fixtureRepositoryConfig } from "../fixture-agents";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { probeRunnerOrchestration } from "./runner-orchestration";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../../src/core";
import { JobLoop, OutboxDispatcher, enqueueJob, getWorkItem, listJobs } from "../../src/db";
import { Orchestrator } from "../../src/loop";
import { createAdmission } from "../../src/scheduler";
import { seed } from "../pglite-fixtures";
import { tempStore } from "../pglite";
import { forGitHub } from "../github-repository";
import { startTestWork, testIssue } from "../start-work";

export async function probeMergeDependencyYield(
  root: string,
  observe: (name: string, passed: boolean, value: unknown) => void,
) {
  await probeRunnerOrchestration(root, observe, true);
  for (const guard of [undefined, () => false]) {
    const label = guard ? "rejected" : "waiting";
    const directory = join(root, label);
    mkdirSync(directory, { recursive: true });
    const { db, close } = await tempStore();
    const clock = new FakeClock(1000);
    const repository = {
      owner: "owner",
      repo: "repo",
      remoteUrl: "https://example.invalid/repo.git",
    };
    const { id: itemId } = await startTestWork(
      db,
      testIssue("WS-2", { title: "Guarded", ...(guard ? {} : { blockedBy: ["outside"] }) }),
      [repository],
    );
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "merge_queue" }).where(eq(q.t.workItem.id, itemId)),
    );
    const jobs = new JobLoop(db, clock);
    let gitHubCalls = 0;
    const orchestrator = new Orchestrator({
      readRepositoryConfig: fixtureRepositoryConfig,
      store: db,
      jobs,
      outbox: new OutboxDispatcher(db, clock),
      clock,
      pawsRoot: directory,
      ...(guard ? { admission: createAdmission({ db: db, authority: guard }) } : {}),
      repositories: [repository],
      githubForRepository: forGitHub(() => ({
        appId: "",
        installationId: "",
        privateKeyPem: "",
        client: {
          async request() {
            gitHubCalls += 1;
            throw new Error("Workspace publication must be held");
          },
        },
      })),
    });
    try {
      await enqueueJob(db, {
        queue: JOB_KIND.merge,
        payload: { itemId },
        now: clock.now(),
      });
      await jobs.tick();
      const successor =
        (await listJobs(db))
          .filter((job) => job.status === "pending")
          .map(({ queue, status }) => ({ queue, status }))[0] ?? null;
      observe(
        `workspace publication fails closed while its dependency guard is ${label}`,
        (await getWorkItem(db, itemId))?.state === "merge_queue" &&
          gitHubCalls === 0 &&
          successor !== null,
        { state: (await getWorkItem(db, itemId))?.state, gitHubCalls, successor },
      );
    } finally {
      await orchestrator.shutdown();
      await close();
    }
  }
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error("Provide a disposable proof directory");
  const observations: unknown[] = [];
  await probeMergeDependencyYield(root, (name, passed, observed) => {
    observations.push({ name, passed, observed });
    writeFileSync(join(root, "observations.json"), JSON.stringify(observations, null, 2));
    assert(passed, name);
  });
  console.log(JSON.stringify({ root, observations: observations.length }));
}
