import { afterEach, describe, expect, test } from "bun:test";
import { FakeClock } from "../src/core";
import {
  enqueueJobOnce,
  JobLoop,
  listImprovementDeliveries,
  listImprovementDeliveryAttempts,
  listImprovementOutcomes,
  listJobs,
  startLoops,
  type Db,
} from "../src/db";
import { improvementCommentUuid, improvementIssueUuid, improvementJobs } from "../src/improvements";
import { createFakeImprovementLinear } from "../src/linear";
import { accept, END, worldPg } from "./improvement-fixtures";
import { waitFor } from "./wait-for";

const MINUTE = 60_000;
const [DELIVERY, OUTCOMES] = improvementJobs({
  store: null as unknown as Db,
  owner: "names",
  linearFor: async () => null,
  sourceUrl: () => "",
}).map((job) => job.queue) as [string, string];
const IMPROVEMENT_JOB = { delivery: DELIVERY, outcomes: OUTCOMES };
const QUEUES = [DELIVERY, OUTCOMES];
const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

type Linear = ReturnType<typeof createFakeImprovementLinear>;

async function world() {
  const linear = createFakeImprovementLinear({
    issues: [
      {
        id: "issue-open",
        identifier: "PAS-60",
        url: null,
        teamId: "team-a",
        state: "open",
        delegated: false,
      },
    ],
  });
  const w = await worldPg({ linear });
  open.push(w.close);
  return { w, linear };
}

function worker(
  store: Db,
  id: string,
  clock: FakeClock,
  linear: Pick<Linear, keyof Linear> | Linear,
) {
  const jobs = improvementJobs({
    store,
    owner: id,
    now: () => clock.now(),
    linearFor: async (workspaceId) => (workspaceId === "ws" ? linear : null),
    sourceUrl: (improvementId) => `https://paws.test/dashboard/improvements/${improvementId}`,
  });
  const loop = new JobLoop(store, clock, { workerId: id, instanceId: id, leaseMs: MINUTE });
  const ran: string[] = [];
  for (const job of jobs)
    loop.register(job.queue, async (_job, context) => {
      ran.push(job.queue);
      await job.run(context.signal);
    });
  const schedule = () =>
    Promise.all(
      jobs.map((job) =>
        enqueueJobOnce(store, {
          queue: job.queue,
          jobKey: job.queue,
          recurringEveryMs: job.everyMs,
          now: clock.now(),
        }),
      ),
    );
  return { loop, schedule, ran, jobs };
}

const schedules = async (store: Db) =>
  (await listJobs(store)).filter((job) => (QUEUES as string[]).includes(job.queue));

const delivery = async (store: Db, improvementId: string, operation = "create_issue") =>
  (await listImprovementDeliveries(store, improvementId)).find((d) => d.operation === operation)!;

describe("improvement jobs", () => {
  test("two workers leave one schedule per operation and web claims none", async () => {
    const { w, linear } = await world();
    const id = w.retro.a;
    expect((await w.api("ada", `/api/improvements/${id}/decision`, accept())).body.status).toBe(
      "decided",
    );
    const clock = new FakeClock(END + 10 * MINUTE);
    const first = worker(w.db, "worker-1", clock, linear);
    const second = worker(w.db, "worker-2", clock, linear);
    const webRan: string[] = [];
    const abort = new AbortController();
    const web = await startLoops({
      store: w.db,
      instanceId: "web-1",
      role: "web",
      signal: abort.signal,
      clock,
      prepare: async ({ jobs }) => {
        for (const job of first.jobs) jobs.register(job.queue, () => void webRan.push(job.queue));
        await first.schedule();
      },
    });
    await Promise.all([first.schedule(), second.schedule(), first.schedule()]);
    const rows = await schedules(w.db);
    expect(rows.map((row) => row.queue).sort()).toEqual([...QUEUES].sort());
    expect(rows.every((row) => row.recurringEveryMs !== null && row.status === "pending")).toBe(
      true,
    );

    await Promise.all([first.loop.tick(QUEUES), second.loop.tick(QUEUES)]);
    await Promise.all([first.loop.tick(QUEUES), second.loop.tick(QUEUES)]);
    expect([...first.ran, ...second.ran].sort()).toEqual([...QUEUES].sort());
    expect((await delivery(w.db, id)).state).toBe("succeeded");
    expect(linear.created).toHaveLength(1);

    const after = await schedules(w.db);
    expect(after).toHaveLength(2);
    expect(after.every((row) => row.status === "pending" && row.runAt > clock.now())).toBe(true);
    expect(after.some((row) => row.lockedBy === "web-1")).toBe(false);
    expect(webRan).toEqual([]);
    abort.abort();
    await web.stop();
  }, 30_000);

  for (const scenario of [
    {
      name: "an issue",
      intent: { kind: "create", teamId: "team-a" },
      method: "createIssue" as const,
      operation: "create_issue",
      remoteId: (id: string) => improvementIssueUuid("ws", id),
    },
    {
      name: "an evidence comment",
      intent: { kind: "link", issue: "PAS-60", addEvidenceComment: true },
      method: "createComment" as const,
      operation: "evidence_comment",
      remoteId: (id: string) => improvementCommentUuid("ws", id),
    },
  ])
    test(`a worker killed after Linear accepted ${scenario.name} is reconciled once by its replacement`, async () => {
      const { w, linear } = await world();
      const id = w.retro.a;
      const decided = await w.api(
        "ada",
        `/api/improvements/${id}/decision`,
        accept(1, scenario.intent),
      );
      expect(decided.body.status).toBe("decided");

      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let accepted = false;
      const dying: Linear = {
        ...linear,
        async [scenario.method](input: never) {
          await (linear[scenario.method] as (value: never) => Promise<unknown>)(input);
          accepted = true;
          await held;
          return { ok: false, failure: "unknown", message: "worker killed" };
        },
      };
      const killedClock = new FakeClock(END + 10 * MINUTE);
      const killed = worker(w.db, "worker-killed", killedClock, dying);
      await killed.schedule();
      const pending = killed.loop.tick([IMPROVEMENT_JOB.delivery]);
      await waitFor(() => accepted, { what: "Linear to accept the request" });
      expect((await delivery(w.db, id, scenario.operation)).remoteId).toBe(scenario.remoteId(id));

      const clock = new FakeClock(END + 30 * MINUTE);
      const replacement = worker(w.db, "worker-new", clock, linear);
      await replacement.schedule();
      expect(await schedules(w.db)).toHaveLength(2);
      expect((await replacement.loop.tick([IMPROVEMENT_JOB.delivery]))?.queue).toBe(
        IMPROVEMENT_JOB.delivery,
      );

      const done = await delivery(w.db, id, scenario.operation);
      expect(done.state).toBe("succeeded");
      expect(done.remoteId).toBe(scenario.remoteId(id));
      release();
      await pending;
      expect((await delivery(w.db, id, scenario.operation)).state).toBe("succeeded");
      expect(linear.calls.filter((call) => call.method === scenario.method)).toHaveLength(1);
      expect(linear.created).toHaveLength(scenario.method === "createIssue" ? 1 : 0);
      expect(linear.comments.size).toBe(scenario.method === "createComment" ? 1 : 0);
      expect((await listImprovementDeliveryAttempts(w.db, done.id)).map((a) => a.outcome)).toEqual([
        "expired",
        "succeeded",
      ]);
    }, 30_000);

  test("transient failures back off, permanent ones are recorded, and outcome sync continues after a deploy", async () => {
    const { w, linear } = await world();
    const transient = w.retro.a;
    const permanent = w.retro.b;
    expect(
      (await w.api("ada", `/api/improvements/${transient}/decision`, accept())).body.status,
    ).toBe("decided");
    expect(
      (
        await w.api(
          "admin",
          `/api/improvements/${permanent}/decision`,
          accept(1, { kind: "create", teamId: "team-b" }),
        )
      ).body.status,
    ).toBe("decided");
    const clock = new FakeClock(END + 10 * MINUTE);
    const before = worker(w.db, "worker-before", clock, linear);
    await before.schedule();

    linear.fail("findIssue", { ok: false, failure: "unavailable", message: "502" });
    linear.fail("findIssue", { ok: false, failure: "unauthorized", message: "401" });
    await before.loop.tick([IMPROVEMENT_JOB.delivery]);
    const waiting = await delivery(w.db, transient);
    expect(waiting).toMatchObject({ state: "failed", blocked: null, error: "502" });
    expect(waiting.nextAttemptAt).toBe(clock.now() + 30_000);
    expect(await delivery(w.db, permanent)).toMatchObject({
      state: "failed",
      blocked: "unauthorized",
      error: "401",
    });

    clock.advance(15_000);
    const calls = linear.calls.length;
    expect((await before.loop.tick([IMPROVEMENT_JOB.delivery]))?.queue).toBe(
      IMPROVEMENT_JOB.delivery,
    );
    expect(linear.calls).toHaveLength(calls);
    clock.advance(15_000);
    await before.loop.tick([IMPROVEMENT_JOB.delivery]);
    expect((await delivery(w.db, transient)).state).toBe("succeeded");
    expect((await delivery(w.db, permanent)).blocked).toBe("unauthorized");
    expect(linear.created).toHaveLength(1);

    await before.loop.tick([IMPROVEMENT_JOB.outcomes]);
    const issueId = improvementIssueUuid("ws", transient);
    const reads = () =>
      linear.calls.filter((call) => call.method === "findIssue" && call.id === issueId).length;
    const readBeforeDeploy = reads();

    clock.advance(10 * MINUTE);
    linear.issues.set(issueId, {
      ...linear.issues.get(issueId)!,
      state: "closed",
      stateType: "completed",
    });
    const after = worker(w.db, "worker-after", clock, linear);
    await after.schedule();
    expect(await schedules(w.db)).toHaveLength(2);
    expect((await after.loop.tick([IMPROVEMENT_JOB.outcomes]))?.queue).toBe(
      IMPROVEMENT_JOB.outcomes,
    );
    expect(reads()).toBe(readBeforeDeploy + 1);
    expect(after.ran).toEqual([IMPROVEMENT_JOB.outcomes]);
    expect(
      (await listImprovementOutcomes(w.db, transient)).map((o) => `${o.track}:${o.state}`),
    ).toContain("implementation:completed");
    expect((await delivery(w.db, permanent)).blocked).toBe("unauthorized");
  }, 30_000);
});
