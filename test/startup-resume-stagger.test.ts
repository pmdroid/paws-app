import { attachTestWork, type TestIssue } from "./start-work";
import { EMPTY_CLOSEOUT_POLICY } from "./helpers";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import type { FakeScript } from "../src/acp/testing/script";
import { FakeClock, JOB_KIND, systemClock, type Clock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getWorkItem,
  listJobs,
  listWorkItems,
  prepareShutdown,
  recoverOnStartup,
  type Db,
} from "../src/db";
import { createAdmission } from "../src/scheduler";
import { copySeededRepo } from "./e2e-harness";
import { tempStore } from "./pglite";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const ISSUES = ["one", "two", "three", "four"];
const RESUME_SPACING_MS = 5_000;

test("a restart with four recovering tasks resumes them one at a time, oldest first", async () => {
  const layout = await repoLayout();
  const { db, close } = await tempStore();
  const issues: TestIssue[] = ISSUES.map((id, index) => ({
    id: id,
    identifier: `ENG-${index + 1}`,
    title: `Write ${id}.txt`,
    description: null,
  }));
  const launches: { key: string; at: number }[] = [];
  const attach = (clock: Clock) => {
    const jobs = new JobLoop(db, clock, { concurrency: 4 });
    const orchestrator = attachTestWork({
      store: db,
      admission: createAdmission({ db }),
      jobs,
      outbox: new OutboxDispatcher(db, systemClock),
      issues,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      launch(input) {
        if (input.purpose === "implement") launches.push({ key: input.itemId, at: clock.now() });
        const steps: FakeScript["steps"] = [{ type: "hang" }];
        const script = path.join(layout.root, `stagger-${launches.length}-${Math.random()}.json`);
        writeFileSync(script, JSON.stringify({ model: "test-claude-model", steps }));
        return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
      },
    });
    return { jobs, orchestrator };
  };

  const first = attach(systemClock);
  const firstStop = new AbortController();
  const firstLoop = first.jobs.run(firstStop.signal);
  let second: ReturnType<typeof attach> | undefined;
  const secondStop = new AbortController();
  let secondLoop: Promise<void> | undefined;
  try {
    const started: string[] = [];
    for (const id of ISSUES) started.push((await first.orchestrator.startIssue(id)).key);
    await until(
      () => launches.length === 4,
      async () => await detail(db),
    );
    firstStop.abort();
    await first.orchestrator.shutdown().catch(() => undefined);
    await firstLoop;
    await prepareShutdown(db);
    expect(
      (await listWorkItems(db)).map((item) => item.state),
      await detail(db),
    ).toEqual(ISSUES.map(() => "recovering"));

    launches.length = 0;
    const clock = new FakeClock(Date.now());
    const restartedAt = clock.now();
    await recoverOnStartup(db, clock.now());
    second = attach(clock);
    secondLoop = second.jobs.run(secondStop.signal, () => Bun.sleep(5));
    const claimed = async () =>
      (await listJobs(db)).filter(
        (job) => job.queue === JOB_KIND.resume && job.status !== "pending",
      ).length;
    let mostAtOnce = 0;
    await until(
      async () => {
        const resuming = (await claimed()) - launches.length;
        mostAtOnce = Math.max(mostAtOnce, resuming);
        if (launches.length === 4) return true;
        const due = (await listJobs(db)).some(
          (job) =>
            job.queue === JOB_KIND.resume && job.status === "pending" && job.runAt <= clock.now(),
        );
        if (resuming <= 0 && !due) clock.advance(1_000);
        return false;
      },
      async () => await detail(db),
    );

    expect(launches.map((launch) => launch.key)).toEqual(started);
    expect(launches.map((launch) => launch.at - restartedAt)).toEqual(
      ISSUES.map((_, index) => index * RESUME_SPACING_MS),
    );
    expect(mostAtOnce).toBeLessThanOrEqual(1);
    expect(
      await Promise.all(
        (await listWorkItems(db)).map(async (item) => (await getWorkItem(db, item.id))?.state),
      ),
      await detail(db),
    ).toEqual(ISSUES.map(() => "running"));
  } finally {
    firstStop.abort();
    secondStop.abort();
    await second?.orchestrator.shutdown().catch(() => undefined);
    await secondLoop?.catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}, 90_000);

async function until(
  done: () => boolean | Promise<boolean>,
  describe: () => Promise<string>,
): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(await describe());
    await Bun.sleep(10);
  }
}

async function detail(db: Db): Promise<string> {
  return JSON.stringify({
    items: (await listWorkItems(db)).map((item) => `${item.key}:${item.state}`),
    jobs: (await listJobs(db)).map(
      (job) => `${job.queue}:${job.status}:${job.runAt}:${job.lastError ?? ""}`,
    ),
  });
}

async function repoLayout(): Promise<{
  root: string;
  bare: string;
  pawsRoot: string;
  home: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(tmpdir(), "paws-stagger-"));
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const pawsRoot = path.join(root, "paws");
  const home = path.join(root, "home");
  await mkdir(home, { recursive: true });
  await mkdir(pawsRoot, { recursive: true });
  await copySeededRepo(
    { ".agents/closeout.yaml": EMPTY_CLOSEOUT_POLICY, "README.md": "paws demo\n" },
    bare,
    seed,
  );
  return { root, bare, pawsRoot, home, cleanup: () => rm(root, { recursive: true, force: true }) };
}
