import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import { dropCatalogModelSteps, enqueueJob } from "../src/db";
import { probedVms, type ProbedVms } from "./issue-vm-probe-fixture";
import { seed } from "./pglite-fixtures";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});
const HOUR = 60 * 60_000;

/* Why: The first VM's list is probed for real. Each case then opens a second VM. */
async function first(offers?: string[]) {
  const f = await probedVms();
  closers.push(f.close);
  const runnerId = await f.vm("one");
  await f.installed(runnerId, "claude");
  await f.models.refresh();
  await f.answer(await f.next(runnerId), { offers });
  expect(await f.catalog(runnerId)).toMatchObject([{ model: "", version: "2.0.0" }]);
  return { f, one: runnerId, probedAt: f.clock.now };
}
async function second(f: ProbedVms, sharesWith?: string, version = "2.0.0") {
  const runnerId = await f.vm("two", { sharesWith });
  await f.installed(runnerId, "claude", version);
  await f.models.refresh();
  return runnerId;
}

test("a new VM takes the list of the same account and agent version without a probe", async () => {
  const { f, one, probedAt } = await first();
  await seed(f.db, (q) => q.orm.delete(q.t.job));
  await enqueueJob(f.db, {
    queue: JOB_KIND.start,
    payload: { itemId: "two", capacityWait: { since: 0, attempt: 1, runnerIds: [] } },
    now: f.clock.now,
    runAt: f.clock.now + 24 * HOUR,
  });
  await f.later(HOUR);
  const two = await second(f, one);
  expect(await f.names(two)).toEqual([]);
  expect(await f.catalog(two)).toEqual([
    {
      model: "",
      version: "2.0.0",
      accountId: await f.accountOf(one, "claude"),
      updatedAt: probedAt,
    },
  ]);
  const woken = await f.db.run((q) =>
    q.all(
      q.orm.select({ runAt: q.t.job.runAt }).from(q.t.job).where(eq(q.t.job.queue, JOB_KIND.start)),
    ),
  );
  expect(woken).toEqual([{ runAt: f.clock.now }]);

  await f.later(5 * HOUR, two);
  await f.models.refresh();
  expect(await f.names(two)).toEqual(["claude default"]);
});

for (const [name, open] of [
  ["another account", (f: ProbedVms) => second(f)],
  ["another agent version", (f: ProbedVms, one: string) => second(f, one, "2.1.0")],
] as const)
  test(`a VM with ${name} probes for itself`, async () => {
    const { f, one } = await first();
    const two = await open(f, one);
    expect(await f.names(two)).toEqual(["claude default"]);
    expect(await f.catalog(two)).toEqual([]);
  });

test("a VM whose agent version isn't known probes for itself", async () => {
  const { f, one } = await first();
  const two = await f.vm("two", { sharesWith: one });
  await f.models.refresh();
  expect(await f.names(two)).toEqual(["claude default"]);
});

test("a list older than six hours isn't taken", async () => {
  const { f, one } = await first();
  await f.later(6 * HOUR);
  const two = await second(f, one);
  expect(await f.names(two)).toEqual(["claude default"]);
});

test("a list that a refused model was taken from is probed again on both VMs", async () => {
  const { f, one } = await first();
  const two = await second(f, one);
  const refused = { agent: "claude", model: "opus", startedAt: f.clock.now };
  await f.db.transaction((q) => dropCatalogModelSteps(q, { ...refused, runnerId: two }));
  await f.later(11 * 60_000, two);
  await f.models.refresh();
  expect(await f.names(two)).toEqual(["claude default"]);
  await f.db.transaction((q) => dropCatalogModelSteps(q, { ...refused, runnerId: one }));
  await f.answer(await f.next(two), { error: "No space left on device" });
  const three = await f.vm("three", { sharesWith: one });
  await f.installed(three, "claude");
  await f.models.refresh();
  expect(await f.names(three)).toEqual(["claude default"]);
});

test("a taken list that lacks a needed model still leads to a probe", async () => {
  const { f, one } = await first(["sonnet"]);
  const two = await f.vm("two", { sharesWith: one });
  await f.installed(two, "claude");
  await seed(f.db, (q) =>
    q.orm
      .update(q.t.issueVm)
      .set({
        spec: {
          vcpus: 4,
          memoryGb: 8,
          diskGb: null,
          packages: [],
          probeAgent: "claude",
          probeProfiles: [{ agent: "claude", model: "opus" }],
        },
      })
      .where(eq(q.t.issueVm.runnerId, two)),
  );
  await f.later(11 * 60_000, two);
  await f.models.refresh();
  expect(await f.names(two)).toEqual(["claude default"]);
});
