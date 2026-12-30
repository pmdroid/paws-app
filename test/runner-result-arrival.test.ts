import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import { enqueueJob } from "../src/db";
import { setJournalSink } from "../src/journal";
import { probedVms, type ProbedVms } from "./issue-vm-probe-fixture";
import { seed } from "./pglite-fixtures";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});
async function vms() {
  const opened = await probedVms();
  closers.push(opened.close);
  return opened;
}
const later = 60 * 60_000;
const jobs = (f: ProbedVms) =>
  f.db.run((q) =>
    q.all(
      q.orm
        .select({ queue: q.t.job.queue, runAt: q.t.job.runAt })
        .from(q.t.job)
        .orderBy(q.t.job.queue),
    ),
  );

test("a probe's result is saved when it arrives, and the next probe goes out with it", async () => {
  const f = await vms();
  const runnerId = await f.vm("one", { agents: ["claude", "codex"] });
  await f.models.refresh();
  expect(await f.open(runnerId)).toEqual(["claude default"]);
  await f.later(2_000);
  expect(await f.answer(await f.next(runnerId))).toEqual({ duplicate: false });
  expect(await f.catalog(runnerId)).toMatchObject([{ model: "", updatedAt: f.clock.now }]);
  expect(await f.open(runnerId)).toEqual(["codex default"]);
});

test("a sign-in check's result lets the probe behind it go out", async () => {
  const f = await vms();
  const runnerId = await f.vm("one");
  await f.health.refresh();
  await f.models.refresh();
  expect(await f.open(runnerId)).toEqual(["claude login"]);
  await f.answer(await f.next(runnerId));
  expect(await f.open(runnerId)).toEqual(["claude default"]);
});

test("a saved list wakes the work that waits for it, and a failed probe doesn't", async () => {
  const f = await vms();
  const runnerId = await f.vm("one", { agents: ["claude", "codex"] });
  const start = JOB_KIND.start;
  const runAt = f.clock.now + later;
  await seed(f.db, (q) => q.orm.delete(q.t.job));
  await enqueueJob(f.db, {
    queue: start,
    payload: { itemId: "one", capacityWait: { since: f.clock.now, attempt: 1, runnerIds: [] } },
    now: f.clock.now,
    runAt,
  });
  await enqueueJob(f.db, { queue: JOB_KIND.schedulerTick, payload: {}, now: f.clock.now, runAt });
  await f.models.refresh();
  await f.answer(await f.next(runnerId), { error: "No space left on device" });
  expect((await jobs(f)).map((job) => job.runAt)).toEqual([runAt, runAt]);
  await f.later(3_000);
  await f.answer(await f.next(runnerId));
  expect((await jobs(f)).map((job) => job.runAt)).toEqual([f.clock.now, f.clock.now]);
});

test("a result stays stored when its handling fails, and the next pass saves it", async () => {
  const f = await vms();
  const lines: string[] = [];
  closers.push(setJournalSink((line) => lines.push(line)));
  const runnerId = await f.vm("one");
  await f.models.refresh();
  const probe = await f.next(runnerId);
  f.onResult.run = () => Promise.reject(new Error("the database went away"));
  expect(await f.answer(probe)).toEqual({ duplicate: false });
  expect(lines.join("\n")).toContain("runner-health.submit.onResult");
  expect(await f.catalog(runnerId)).toEqual([]);
  await f.models.refresh();
  expect(await f.catalog(runnerId)).toHaveLength(1);
});

test("a result handled twice at once is saved once and queues one probe", async () => {
  const f = await vms();
  const runnerId = await f.vm("one", { agents: ["claude", "codex"] });
  await f.models.refresh();
  f.onResult.run = async () => undefined;
  await f.answer(await f.next(runnerId));
  await Promise.all([f.models.refresh(runnerId), f.models.refresh(), f.models.refresh(runnerId)]);
  expect(await f.names(runnerId)).toEqual(["claude default", "codex default"]);
  const finished = await f.db.run((q) =>
    q.all(
      q.orm
        .select({ at: q.t.agentModelProbe.finishedAt })
        .from(q.t.agentModelProbe)
        .where(eq(q.t.agentModelProbe.agent, "claude")),
    ),
  );
  expect(finished).toEqual([{ at: f.clock.now }]);
});

test("a repeated result changes nothing", async () => {
  const f = await vms();
  const runnerId = await f.vm("one");
  await f.models.refresh();
  const probe = await f.next(runnerId);
  await f.answer(probe);
  let handled = 0;
  f.onResult.run = async () => void handled++;
  expect(await f.answer(probe)).toEqual({ duplicate: true });
  expect(handled).toBe(0);
});
