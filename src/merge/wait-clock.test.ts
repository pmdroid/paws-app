import { expect, onTestFinished, test } from "bun:test";
import { FakeClock, JOB_KIND } from "../core";
import {
  sessionActivitySteps,
  applyWorkItemEvent,
  JobLoop,
  enqueueJob,
  insertQueuedItem,
} from "../db";
import { tempStore } from "../../test/pglite";
import { parkMerge, type MergeWait } from "./wait";

const minute = 60_000;
async function timeline() {
  const { db, close } = await tempStore();
  onTestFinished(close);
  const clock = new FakeClock(1000);
  const itemId = "item";
  await insertQueuedItem(db, { id: itemId, now: clock.now() });
  await enqueueJob(db, { queue: JOB_KIND.merge, payload: { itemId }, now: clock.now() });
  const poll = async (at: number, wait: Partial<MergeWait>) => {
    clock.advance(1000 + at * minute - clock.now());
    const loop = new JobLoop(db, clock);
    let outcome = "";
    loop.register(JOB_KIND.merge, async (job) => {
      outcome = await parkMerge(db, job, clock.now(), { head: "h", ...wait });
    });
    await loop.tick();
    return outcome;
  };
  return Object.assign(poll, { db, clock, itemId });
}
const native = { githubQueue: { queued: true } };
test("the native queue starts a full day after CI on the same head", async () => {
  const poll = await timeline();
  expect(await poll(0, {})).toBe("parked");
  for (const at of [15, 30, 45, 1454]) expect(await poll(at, native)).toBe("parked");
  expect(await poll(1455, native)).toBe("expired");
});
test("a new head starts a fresh native queue clock", async () => {
  const poll = await timeline();
  await poll(0, native);
  await poll(60, { ...native, head: "new" });
  expect(await poll(1440, { ...native, head: "new" })).toBe("parked");
  expect(await poll(1500, { ...native, head: "new" })).toBe("expired");
});
test("time in the native queue is not CI time", async () => {
  const poll = await timeline();
  await poll(0, native);
  await poll(15, {});
  expect(await poll(374, {})).toBe("parked");
  expect(await poll(375, {})).toBe("ask");
});
test("new heads and a two-hour review do not erase accumulated CI time", async () => {
  const poll = await timeline();
  for (let hour = 0; hour <= 7; hour++) {
    const wait = hour === 2 || hour === 3 ? { reason: "review" as const, queued: true } : {};
    expect(await poll(hour * 60, { head: String(hour), ...wait })).toBe("parked");
  }
  expect(await poll(480, { head: "8" })).toBe("ask");
});

test("one session note for missing CI across heads and a pause, none for a running check", async () => {
  const poll = await timeline();
  const { db, itemId } = poll;
  const notes = () => db.run((q) => sessionActivitySteps(q, { itemId, sessionIds: [] }));
  const missing = { missingChecks: ["linux build"] };
  await poll(0, missing);
  await poll(29, missing);
  expect(await notes()).toHaveLength(0);
  await poll(30, missing);
  await poll(45, { reason: "review" });
  await poll(60, { ...missing, head: "next" });
  expect((await notes()).map((n) => n.body)).toEqual([expect.stringContaining("linux build")]);
  const other = await timeline();
  await other(0, {});
  await other(45, {});
  expect(
    await other.db.run((q) => sessionActivitySteps(q, { itemId, sessionIds: [] })),
  ).toHaveLength(0);
});
test("replacement job resumes the CI clock after re-verification", async () => {
  const poll = await timeline();
  const { db, itemId, clock } = poll;
  for (const event of ["dispatched", "turn_ended", "closeout_accepted"] as const)
    await applyWorkItemEvent(db, itemId, event, { now: clock.now() });
  await poll(0, {});
  clock.advance(120 * minute);
  await applyWorkItemEvent(db, itemId, "reverify_requested", { now: clock.now() });
  clock.advance(60 * minute);
  await applyWorkItemEvent(db, itemId, "closeout_accepted", { now: clock.now() });
  await db.run((q) => q.exec(q.orm.delete(q.t.job)));
  await enqueueJob(db, { queue: JOB_KIND.merge, payload: { itemId }, now: clock.now() });
  expect(await poll(180, { head: "changed" })).toBe("parked");
  expect(await poll(419, { head: "changed" })).toBe("parked");
  expect(await poll(420, { head: "changed" })).toBe("ask");
});

test("provider outages and rate limits cannot restart the same head's native queue deadline", async () => {
  const poll = await timeline();
  await poll(0, native);
  await poll(120, { waitReason: "merge_unavailable" });
  await poll(240, { waitReason: "rate_limit" });
  await poll(480, native);
  expect(await poll(1439, native)).toBe("parked");
  expect(await poll(1440, native)).toBe("expired");
});
