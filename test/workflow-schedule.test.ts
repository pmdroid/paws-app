import { afterEach, describe, expect, test } from "bun:test";
import { due, type Schedule } from "../src/workflows/schedule";
import { example, MONDAY, workflowWorld, type WorldOptions } from "./workflow-files-world";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const shut of closers.splice(0).reverse()) await shut();
});
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/* Invariant: 08:00 in Los Angeles on the Monday when these tests begin. */
const FIRST = MONDAY + 9 * HOUR;
const digest = example("quality/weekly-digest");
async function world(options?: WorldOptions) {
  const w = await workflowWorld({ "quality/weekly-digest": digest }, options);
  closers.push(w.close);
  const to = (at: number) => void w.clock.advance(at - w.clock.now());
  const runs = async () => (await w.runs()).map(({ subject }) => subject);
  return { ...w, to, runs, tick: () => w.first.service.tick() };
}

test("one report each week, without a ticket, a person, a model or an agent", async () => {
  const w = await world();
  await w.tick();
  expect(await w.runs()).toEqual([]);
  w.to(FIRST);
  await w.tick();
  await w.tick();
  expect(await w.drain()).toMatchObject({
    state: "done",
    rows: { publish: { gives: { title: "Quality last week" } } },
  });
  expect((await w.run()).input).toEqual({ from: FIRST - 7 * DAY, to: FIRST });
  expect([w.asked, w.looks, await w.work()]).toEqual([[], [], []]);
  expect(new Set((await w.executions()).map(({ kind }) => kind))).toEqual(new Set(["step"]));
  w.to(FIRST + 7 * DAY);
  await w.tick();
  expect(await w.runs()).toEqual([
    "paws:quality/weekly-digest:2027-01-04",
    "paws:quality/weekly-digest:2027-01-11",
  ]);
});

test("two control planes at the same moment give exactly one", async () => {
  const w = await world({ connections: 4 });
  const second = await w.plane("two");
  w.to(FIRST);
  await Promise.all([w.tick(), second.service.tick(), w.tick(), second.service.tick()]);
  expect(await w.runs()).toEqual(["paws:quality/weekly-digest:2027-01-04"]);
  await Promise.all([w.drain(), second.drain()]);
  expect(await w.executions()).toHaveLength(4);
});

test("a Paws that was off at the time writes it later, but not after a day", async () => {
  const w = await world();
  w.to(FIRST + 20 * HOUR);
  await w.tick();
  expect((await w.run()).input).toEqual({ from: FIRST - 7 * DAY, to: FIRST });
  w.to(FIRST + 7 * DAY + 25 * HOUR);
  await w.tick();
  expect(await w.runs()).toHaveLength(1);
});

test("another time on the same day gives no second report", async () => {
  const w = await world();
  w.to(FIRST);
  await w.tick();
  w.repository.files["quality/weekly-digest"] = digest.replace("08:00", "10:00");
  await w.first.service.read();
  w.to(FIRST + 3 * HOUR);
  await w.tick();
  expect(await w.runs()).toHaveLength(1);
});

test("two schedules of one file on the same day give two reports, and each only once", async () => {
  const w = await world();
  const one = /  - use: paws\/schedule\n    with: .*\n/.exec(digest)![0];
  const second = one.replace("08:00", "17:00");
  w.repository.files["quality/weekly-digest"] = digest.replace(one, one + second);
  await w.first.service.read();
  for (const hours of [0, 1, 9, 10]) {
    w.to(FIRST + hours * HOUR);
    await w.tick();
  }
  expect(await w.runs()).toEqual([
    "paws:quality/weekly-digest:2027-01-04",
    "paws:quality/weekly-digest:2027-01-04:2",
  ]);
});

test("a file that came after the time waits for the next one", async () => {
  const w = await world();
  w.repository.files = {};
  await w.first.service.read();
  w.to(FIRST + HOUR);
  w.repository.files = { "quality/weekly-digest": digest };
  await w.first.service.read();
  await w.tick();
  expect(await w.runs()).toEqual([]);
});

describe("which time is due", () => {
  const daily: Schedule = { every: "day", at: "08:00", day: "monday", zone: "America/Los_Angeles" };
  const on = (date: string) => Date.parse(date);

  test("the clock of the zone counts, also when it changes", () => {
    for (const [day, now, from] of [
      ["2027-03-14", "2027-03-14T15:00Z", "2027-03-13T16:00Z"],
      ["2027-11-07", "2027-11-07T16:00Z", "2027-11-06T15:00Z"],
    ] as const) {
      expect(due(daily, 0, on(now))).toEqual({ key: day, from: on(from), to: on(now) });
      expect(due(daily, on(now) - HOUR, on(now) - 1)).toBeNull();
    }
  });

  test("a week around the change starts where the last one ended", () => {
    const weekly: Schedule = { ...daily, every: "week" };
    expect(due(weekly, 0, on("2027-03-15T15:00Z"))).toEqual({
      ...{ key: "2027-03-15", from: on("2027-03-08T16:00Z"), to: on("2027-03-15T15:00Z") },
    });
  });

  test("after a time that the change skips, the next one covers what the skipped one didn't", () => {
    const night = { ...daily, at: "02:30", day: "sunday" };
    expect(due(night, 0, on("2027-03-15T09:30Z"))?.from).toBe(on("2027-03-13T10:30Z"));
    expect(due({ ...night, every: "week" }, 0, on("2027-03-21T09:30Z"))).toEqual({
      ...{ key: "2027-03-21", from: on("2027-03-07T10:30Z"), to: on("2027-03-21T09:30Z") },
    });
  });

  test("a time that the change skips doesn't come that day, and one that comes twice comes once", () => {
    const night = { ...daily, at: "02:30" };
    expect(due(night, on("2027-03-14T08:00Z"), on("2027-03-15T08:00Z"))).toBeNull();
    expect(due(night, 0, on("2027-03-15T09:30Z"))?.key).toBe("2027-03-15");
    const twice = { ...daily, at: "01:30" };
    const first = due(twice, 0, on("2027-11-07T08:30Z"));
    expect(first?.key).toBe("2027-11-07");
    expect(due(twice, 0, on("2027-11-07T09:30Z"))?.key).toBe("2027-11-07");
  });
});
