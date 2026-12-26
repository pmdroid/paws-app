import { writeAgentSettings } from "./fixture-agent-defaults";
import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import { tempHome } from "./helpers";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  deferWorkItem,
  getWorkItem,
  insertQueuedItem,
  listItemHolds,
  listJobs,
  listOutbox,
  listRuns,
  postgresDb,
  type Job,
  saveRunProfileSteps,
  type Db,
  type WorkItemRecord,
} from "../src/db";
import { useMemorySettings } from "../src/config";
import { createFakeTracker } from "../src/linear";
import { Orchestrator } from "../src/loop";
import { UsageLimitPause } from "../src/runner-backend";
import { quotaOnlyRefusal } from "../src/runner-placement";
import { dispatch } from "../src/scheduler";
import { seed as seedRows } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { workspaceAdmission } from "./fake-workspace";

const HOUR = 60 * 60_000;
const codex = {
  implementer: { agent: "codex", model: "gpt-frozen" },
  reviewer: { agent: "codex", model: "gpt-review" },
} as const;
const claude = {
  implementer: { agent: "claude", model: "opus" },
  reviewer: { agent: "claude", model: "sonnet" },
} as const;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

type Internals = {
  leaveCoolingAgent(item: WorkItemRecord, job: Job, error: unknown): Promise<boolean>;
  ensureRun(item: WorkItemRecord, fresh?: boolean): Promise<{ id: string }>;
  replaceCoolingReviewer(
    item: WorkItemRecord,
    runId: string,
    agent: string,
    until: number,
  ): Promise<boolean>;
  readProfileSnapshot(id: string): Promise<{ profiles: typeof claude; candidate?: unknown } | null>;
  leasedJobs: Map<string, Job>;
};

async function fixture(frozen: object = codex, agent = "codex", labels?: Map<string, string>) {
  const { db: plain, close } = await tempStore();
  const db = labels ? postgresDb(plain.orm, () => labels) : plain;
  const root = tempHome();
  const clock = new FakeClock(Date.UTC(2026, 11, 10, 4));
  const settings = useMemorySettings(root);
  cleanups.push(async () => {
    settings.release();
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  const orchestrator = new Orchestrator({
    tracker: createFakeTracker(),
    store: db,
    pawsRoot: root,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
  });
  const queued = await insertQueuedItem(db, { id: "item-1", now: clock.now() });
  const { run } = await beginImplementRun(db, queued.id, clock.now());
  await db.transaction((q) =>
    saveRunProfileSteps(
      q,
      run.id,
      {
        profiles: frozen,
        sources: { implementer: "workspace", reviewer: "workspace" },
        candidate: { session: "kept", model: "opus", provider: "anthropic" },
      },
      clock.now(),
    ),
  );
  await seedRows(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ state: "queued", sessionKey: "ses_1" })
      .where(eq(q.t.workItem.id, queued.id)),
  );
  const item = async () => (await getWorkItem(db, queued.id))!;
  const pause = (ms: number, quotaOnly = true) =>
    new UsageLimitPause(agent, clock.now() + ms, clock.now() + ms, null, undefined, quotaOnly);
  const job = { id: 1, queue: JOB_KIND.resume, payload: { itemId: queued.id, runId: run.id } };
  return {
    db,
    root,
    clock,
    run,
    item,
    pause,
    job: job as unknown as Job,
    internals: orchestrator as unknown as Internals,
  };
}

async function usageHold(f: Awaited<ReturnType<typeof fixture>>, until: number, agent = "codex") {
  await deferWorkItem(f.db, await f.item(), {
    retry: 0,
    delayMs: 15 * 60_000,
    handoff: null,
    message: null,
    now: f.clock.now(),
    usageLimitAgent: agent,
    usageLimitUntil: until,
  });
  await dispatch(f.db, { now: f.clock.now(), admission: workspaceAdmission(f.db) });
  return listItemHolds(f.db);
}

const thoughts = async (db: Db) =>
  (await listOutbox(db))
    .map((row) => (row.payload as { body?: string }).body ?? "")
    .filter((body) => body.includes("usage limit"));

test("a frozen Codex run in a 3-day cooldown starts a fresh Claude run, ends the old one and says so once", async () => {
  const f = await fixture();
  await writeAgentSettings(f.root, { defaults: claude });
  expect(await f.internals.leaveCoolingAgent(await f.item(), f.job, f.pause(72 * HOUR))).toBe(true);
  const resume = (await listJobs(f.db)).find(
    (job) => job.queue === JOB_KIND.resume && job.status === "pending",
  )!;
  expect(resume.payload).toMatchObject({ runId: f.run.id, freshRun: true });
  expect(resume.payload).not.toHaveProperty("usageLimitAgent");
  f.internals.leasedJobs.set("item-1", resume);
  const next = await f.internals.ensureRun(await f.item(), true);
  expect(next.id).not.toBe(f.run.id);
  expect((await f.item()).currentRunId).toBe(next.id);
  expect((await f.internals.readProfileSnapshot(next.id))!.profiles).toEqual(claude);
  const runs = new Map((await listRuns(f.db)).map((run) => [run.id, run.status]));
  expect(runs.get(f.run.id)).toBe("ended");
  expect(runs.get(next.id)).toBe("active");
  expect(await thoughts(f.db)).toEqual([
    "Codex usage limit reached until Sun 13 Dec 04:00 UTC; continuing with Claude opus.",
  ]);
  expect(await listItemHolds(f.db)).toEqual([]);
});

test("a plugin agent's cooldown is named by its label in the hold and in the switch", async () => {
  const agent = "sample-agent";
  const frozen = { implementer: { agent, model: "sample" }, reviewer: claude.reviewer };
  const labels = new Map([[agent, "Sample agent"]]);
  const held = await fixture(frozen, agent, labels);
  expect(await usageHold(held, held.clock.now() + 72 * HOUR, agent)).toMatchObject([
    { blockers: ["Sample agent usage limit reached until Sun 13 Dec 04:00 UTC"] },
  ]);
  const f = await fixture(frozen, agent, labels);
  await writeAgentSettings(f.root, { defaults: claude });
  expect(await f.internals.leaveCoolingAgent(await f.item(), f.job, f.pause(72 * HOUR))).toBe(true);
  const resume = (await listJobs(f.db)).find(
    ({ queue, payload }) =>
      queue === JOB_KIND.resume && (payload as { freshRun?: boolean }).freshRun === true,
  )!;
  f.internals.leasedJobs.set("item-1", resume);
  await f.internals.ensureRun(await f.item(), true);
  expect(await thoughts(f.db)).toEqual([
    "Sample agent usage limit reached until Sun 13 Dec 04:00 UTC; continuing with Claude opus.",
  ]);
});

test("a cooldown that ends within the hour keeps the run and holds the item with the reset time", async () => {
  const f = await fixture();
  await writeAgentSettings(f.root, { defaults: claude });
  expect(await f.internals.leaveCoolingAgent(await f.item(), f.job, f.pause(30 * 60_000))).toBe(
    false,
  );
  expect((await f.item()).currentRunId).toBe(f.run.id);
  expect(await usageHold(f, f.clock.now() + 30 * 60_000)).toEqual([
    {
      itemId: "item-1",
      reason: "slot",
      blockers: ["Codex usage limit reached until Thu 10 Dec 04:30 UTC"],
    },
  ]);
});

test("with only Codex in the settings the item waits on its run with a usage-limit hold", async () => {
  const f = await fixture();
  await writeAgentSettings(f.root, { defaults: codex });
  expect(await f.internals.leaveCoolingAgent(await f.item(), f.job, f.pause(72 * HOUR))).toBe(
    false,
  );
  expect((await listRuns(f.db)).map((run) => run.id)).toEqual([f.run.id]);
  expect(await usageHold(f, f.clock.now() + 72 * HOUR)).toEqual([
    {
      itemId: "item-1",
      reason: "slot",
      blockers: ["Codex usage limit reached until Sun 13 Dec 04:00 UTC"],
    },
  ]);
  expect(await thoughts(f.db)).toEqual([]);
});

test("an offline runner in the refusals doesn't start a fresh run", async () => {
  expect(quotaOnlyRefusal(["quota_cooldown", "offline"])).toBe(false);
  const f = await fixture();
  await writeAgentSettings(f.root, { defaults: claude });
  expect(
    await f.internals.leaveCoolingAgent(await f.item(), f.job, f.pause(72 * HOUR, false)),
  ).toBe(false);
  expect((await listRuns(f.db)).map((run) => run.id)).toEqual([f.run.id]);
});

test("a cooling reviewer during Closeout is re-resolved while the implementer and its session stay", async () => {
  const f = await fixture({ implementer: claude.implementer, reviewer: codex.reviewer });
  await writeAgentSettings(f.root, { defaults: claude });
  const until = f.clock.now() + 72 * HOUR;
  expect(await f.internals.replaceCoolingReviewer(await f.item(), f.run.id, "codex", until)).toBe(
    true,
  );
  expect(await f.internals.readProfileSnapshot(f.run.id)).toMatchObject({
    profiles: claude,
    candidate: { session: "kept", model: "opus", provider: "anthropic" },
  });
  expect((await f.item()).currentRunId).toBe(f.run.id);
  expect(await thoughts(f.db)).toEqual([
    "Codex usage limit reached until Sun 13 Dec 04:00 UTC; continuing with Claude sonnet.",
  ]);
  await writeAgentSettings(f.root, { defaults: codex });
  expect(await f.internals.replaceCoolingReviewer(await f.item(), f.run.id, "codex", until)).toBe(
    false,
  );
});
