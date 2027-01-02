import { afterEach, expect, test } from "bun:test";
import {
  closeFallbackAttemptsSteps,
  fallbackHistorySteps,
  itemTurnSteps,
  recordFallbackAttemptSteps,
} from "../src/db";
import { runnerWorkFixture } from "./runner-work-fixture";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const fixture of open.splice(0)) await fixture.close();
});

const CALL = "implementer:work:one";
const POLICY = "policy";

async function setup() {
  const fixture = await runnerWorkFixture();
  open.push(fixture);
  const { db, run, item, runnerId, clock } = fixture;
  const record = (
    more: Partial<Parameters<typeof recordFallbackAttemptSteps>[1]> & { reason: string },
  ) => {
    const { reason, ...rest } = more;
    return db.transaction((q) =>
      recordFallbackAttemptSteps(q, {
        ...{ runId: run.id, callId: CALL, policyKey: POLICY, outcome: "failed", runnerId },
        ...{ excludedKey: runnerId, now: clock.at },
        failure: { where: runnerId, reason, category: reason },
        ...rest,
      }),
    );
  };
  const history = (callId = CALL, policyKey = POLICY) =>
    db.run((q) => fallbackHistorySteps(q, run.id, callId, policyKey));
  const numbers = () =>
    db.run((q) => q.all(q.orm.select().from(q.t.execution).orderBy(q.t.execution.number)));
  const turn = () => db.run((q) => itemTurnSteps(q, item.id));
  return { ...fixture, fixture, record, history, numbers, turn };
}

test("a failure before any command is an ended number with its reason, and the next turn names it", async () => {
  const { fixture, record, history, numbers, turn, run, runnerId } = await setup();
  expect(await record({ reason: "The runner was busy." })).toBe(true);
  expect(await turn()).toBeNull();
  await fixture.admit(1);
  const [refused, sent] = await numbers();
  expect(refused).toMatchObject({
    ...{ number: 2, state: "failed", reason: "The runner was busy.", dispatchId: null },
    input: { runId: run.id, runnerId },
  });
  expect(sent).toMatchObject({
    ...{ number: 3, state: "away" },
    input: { after: { execution: refused!.id, reason: "The runner was busy." } },
  });
  expect((await turn())?.id).toBe(sent!.id);
  expect(await history()).toEqual({
    excluded: [runnerId],
    recoveries: 1,
    stops: [{ where: runnerId, reason: "The runner was busy.", category: "The runner was busy." }],
  });
});

test("the same refusal of the same runner counts once, also when another control plane tries again", async () => {
  const { record, history, numbers } = await setup();
  expect(await record({ reason: "Busy" })).toBe(true);
  expect(await record({ reason: "Busy" })).toBe(false);
  expect(await record({ reason: "Limit", outcome: "usage_limit", excludedKey: "" })).toBe(true);
  expect(await numbers()).toMatchObject([
    { number: 1, state: "working" },
    { number: 2, state: "failed" },
    { number: 3, state: "failed", input: { after: { reason: "Busy" } } },
  ]);
  expect((await history()).recoveries).toBe(1);
});

test("a turn that failed keeps its number and its answer, and says there why it was no use", async () => {
  const { fixture, record, history, numbers, turn, runnerId } = await setup();
  const { command, submit } = await fixture.admit(1);
  await fixture.work.acknowledge(runnerId, command.id);
  await submit();
  const answered = (await turn())!;
  expect(answered).toMatchObject({ state: "done", result: { commandId: command.id } });
  await record({
    ...{ reason: "Usage limit", outcome: "usage_limit", excludedKey: "", turn: answered.id },
  });
  expect(await numbers()).toHaveLength(1);
  expect(await turn()).toEqual(answered);
  expect(await history()).toMatchObject({ excluded: [], recoveries: 0, pendingUsage: runnerId });
});

test("what failed belongs to its own call and settings, and is over once that call went well", async () => {
  const { db, record, history, run, runnerId } = await setup();
  const prepare = "implementer:prepare:one";
  await record({ reason: "No disk", callId: prepare });
  await record({ reason: "No network" });
  expect((await history()).stops?.map(({ reason }) => reason)).toEqual(["No network"]);
  expect((await history(CALL, "other")).excluded).toEqual([]);
  await db.run((q) => closeFallbackAttemptsSteps(q, run.id, CALL));
  expect(await history()).toEqual({ excluded: [], recoveries: 0 });
  expect((await history(prepare)).excluded).toEqual([runnerId]);
  expect(await record({ reason: "No network" })).toBe(true);
  expect((await history()).recoveries).toBe(1);
});
