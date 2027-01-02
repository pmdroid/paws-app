import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND, type FollowedTurn } from "../src/core";
import {
  claimNextJob,
  getItemCandidate,
  getWorkItem,
  heartbeatInstance,
  INSTANCE_DEAD_MS,
  itemTurnSteps,
  listJobs,
  parkTurnSteps,
  restart,
} from "../src/db";
import { followedTurn } from "../src/loop/followed-turn";
import { dispatch } from "../src/scheduler";
import { seed } from "./pglite-fixtures";
import { runnerWorkFixture } from "./runner-work-fixture";
import { follower, turnPlanes } from "./turn-planes";

type Planes = Awaited<ReturnType<typeof turnPlanes>>;
const TIMEOUT = 60_000;

async function planes(body: (f: Planes) => Promise<void>, names?: string[]) {
  const f = await turnPlanes(names);
  try {
    await f.start();
    await body(f);
  } finally {
    await f.close();
  }
}

const taken = async (f: Planes) =>
  (await getItemCandidate(f.db, (await f.item()).id))?.sha === f.candidate &&
  (await f.item()).state !== "running";

async function used(f: Planes) {
  expect(f.sent).toHaveLength(1);
  expect(await f.turns()).toMatchObject([{ number: 1, state: "done" }]);
}

test(
  "nobody waits for a turn, and another control plane takes its answer",
  () =>
    planes(async (f) => {
      const turn = await f.turn(f.first);
      const second = await f.plane();
      expect(await second.look()).toBeNull();
      await f.answer(turn, { candidateSha: f.candidate });
      await f.until(async () => {
        await second.look();
        return await taken(f);
      }, "the answer");
      await used(f);
    }),
  TIMEOUT,
);

test(
  "a control plane that dies right after it sent the command leaves a turn that the next one finds",
  () =>
    planes(async (f) => {
      const turn = await f.turn(f.first);
      const job = (await follower(f.db))!;
      const { follows: _, waitsFor: __, ...payload } = job.payload as Record<string, unknown>;
      const now = Date.now();
      const held = {
        payload,
        status: "running",
        lockedBy: "gone",
        lockedUntil: now - 1,
        runAt: 0,
      } as const;
      await seed(f.db, (q) => q.orm.update(q.t.job).set(held).where(eq(q.t.job.id, job.id)));
      await heartbeatInstance(f.db, f.first.instanceId, now - 2 * INSTANCE_DEAD_MS);
      const second = await f.plane();
      const followed = async () => followedTurn((await follower(f.db))?.payload)?.execution;
      await f.until(async () => {
        await second.look();
        return (await followed()) === (await f.turns())[0]!.id;
      }, "the next control plane");
      await f.answer(turn, { candidateSha: f.candidate });
      await f.until(async () => {
        await second.look();
        return await taken(f);
      }, "the answer");
      await used(f);
    }),
  TIMEOUT,
);

test(
  "an answer that a control plane took before it died is taken again, not asked for again",
  () =>
    planes(async (f) => {
      const turn = await f.turn(f.first);
      await f.answer(turn, { candidateSha: f.candidate });
      await f.work.finish(turn.command.runId, turn.command.generation);
      const second = await f.plane();
      await f.until(async () => {
        await second.look();
        return await taken(f);
      }, "the answer");
      await used(f);
    }),
  TIMEOUT,
);

test(
  "two control planes at once take one answer once, and its usage counts once",
  () =>
    planes(async (f) => {
      const turn = await f.turn(f.first);
      const second = await f.plane();
      const usage = { tokens: { input: 10, output: 5, total: 15 } };
      await f.answer(turn, { candidateSha: f.candidate, usage });
      await f.until(async () => {
        await Promise.all([f.first.look(), second.look(), f.first.look(), second.look()]);
        return await taken(f);
      }, "the answer");
      await used(f);
      const counted = await f.db.run((q) => q.all(q.orm.select().from(q.t.runnerExecutionUsage)));
      expect(counted.filter((row) => row.commandId === turn.command.id)).toHaveLength(1);
    }),
  TIMEOUT,
);

test(
  "after a usage limit the next turn is a new number on another account, which says why",
  () =>
    planes(
      async (f) => {
        const turn = await f.turn(f.first);
        const agentFailure = { kind: "usage_limit", resetsAt: Date.now() + 120_000 } as const;
        await f.answer(turn, { stopReason: "error", agentFailure });
        const second = await f.plane();
        const next = await f.turn(second);
        expect(next.runnerId).not.toBe(turn.runnerId);
        expect(next.command.account?.accountId).not.toBe(turn.command.account?.accountId);
        const [now, before] = await f.turns();
        expect([now, before]).toMatchObject([
          { number: 2, state: "away", input: { after: { execution: before!.id } } },
          { number: 1 },
        ]);
        expect(followedTurn((await follower(f.db))?.payload)?.execution).toBe(now!.id);
        await f.answer(next, { candidateSha: f.candidate });
        await f.until(async () => {
          await f.first.look();
          return await taken(f);
        }, "the answer");
        expect(f.sent).toHaveLength(2);
      },
      ["first", "second"],
    ),
  TIMEOUT,
);

test(
  "a failed turn is noted and left in one step, so a control plane that dies there loses neither",
  () =>
    planes(
      async (f) => {
        const turn = await f.turn(f.first);
        const agentFailure = { kind: "usage_limit", resetsAt: Date.now() + 120_000 } as const;
        await f.answer(turn, { stopReason: "error", agentFailure });
        const goesOn = Promise.withResolvers<void>();
        let noted = false;
        const dying = await f.plane(() => {
          noted = true;
          return goesOn.promise;
        });
        const looks: Promise<unknown>[] = [];
        await f.until(() => {
          looks.push(dying.look());
          return noted;
        }, "the failed turn");
        const attempts = await f.db.run((q) => q.all(q.orm.select().from(q.t.execution)));
        expect(attempts).toMatchObject([
          { number: 1, result: { stop: { outcome: "usage_limit" } } },
        ]);
        const job = (await listJobs(f.db)).find(({ queue }) => queue === JOB_KIND.start)!;
        expect(job.payload).not.toHaveProperty("follows");
        expect(f.sent).toHaveLength(1);
        goesOn.resolve();
        await f.until(() => f.sent.length === 2, "the next turn");
        await Promise.all(looks);
      },
      ["first", "second"],
    ),
  TIMEOUT,
);

const tooSlow = () => new DOMException("The operation timed out.", "TimeoutError");

type Plane = Awaited<ReturnType<Planes["plane"]>>;

/* Invariant: A call fails in this look. The turn is still the same one, and its job sleeps for a moment. */
async function failedLook(f: Planes, by: Plane, failed: number) {
  let job: Awaited<ReturnType<typeof follower>>;
  await f.until(async () => {
    await by.look();
    job = await follower(f.db);
    return (followedTurn(job?.payload) as FollowedTurn | undefined)?.failed === failed;
  }, `failed look ${failed}`);
  if (!job) throw new Error("Nobody follows the turn");
  const { id } = job;
  expect(job.runAt).toBeGreaterThan(Date.now() + 10_000);
  expect((await f.item()).state).toBe("running");
  expect((await f.turns())[0]).toMatchObject({ number: 1 });
  expect(f.sent).toHaveLength(1);
  expect(await f.cancelled()).toBe(false);
  await seed(f.db, (q) => q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.id, id)));
}

test(
  "a call that takes too long for what a turn said is made again, and the turn goes on",
  () =>
    planes(async (f) => {
      const turn = await f.turn(f.first);
      let calls = 0;
      const second = await f.plane(undefined, undefined, {
        pullRequest: {
          async update() {
            if (++calls === 1) throw tooSlow();
          },
        },
      });
      await f.say(turn, 1, { type: "pull_request", title: "Write output", body: "It writes." });
      await failedLook(f, second, 1);
      expect(calls).toBe(1);
      await f.until(async () => {
        await second.look();
        return calls === 2 && (await follower(f.db)) !== undefined;
      }, "the same call again");
      expect(followedTurn((await follower(f.db))?.payload)).not.toHaveProperty("failed");
      await f.answer(turn, { candidateSha: f.candidate });
      await f.until(async () => {
        await second.look();
        return await taken(f);
      }, "the answer");
      expect(calls).toBe(2);
      await used(f);
    }),
  TIMEOUT,
);

test(
  "a call that takes too long before Paws looks at a turn leaves the turn alone",
  () =>
    planes(async (f) => {
      const turn = await f.turn(f.first);
      let fails = true;
      const second = await f.plane(undefined, undefined, undefined, () => {
        if (fails) throw tooSlow();
      });
      await f.say(turn, 1, { type: "pull_request", title: "Write output", body: "It writes." });
      for (const failed of [1, 2, 3, 4, 5, 6, 7]) await failedLook(f, second, failed);
      fails = false;
      await f.answer(turn, { candidateSha: f.candidate });
      await f.until(async () => {
        await second.look();
        return await taken(f);
      }, "the answer");
      await used(f);
    }),
  TIMEOUT,
);

test(
  "a call that keeps failing after the end of a turn is tried a few times",
  () =>
    planes(async (f) => {
      const turn = await f.turn(f.first);
      const second = await f.plane(undefined, undefined, {
        pullRequest: {
          async update() {
            throw tooSlow();
          },
        },
      });
      await f.say(turn, 1, { type: "pull_request", title: "Write output", body: "It writes." });
      await f.answer(turn, { candidateSha: f.candidate });
      for (const failed of [1, 2, 3, 4, 5]) await failedLook(f, second, failed);
      await f.until(async () => {
        await second.look();
        return (await follower(f.db)) === undefined;
      }, "the end of the looks");
      expect((await f.item()).state).toBe("recovering");
    }),
  TIMEOUT,
);

test(
  "a question ends the turn, and its answer hours later is a new turn without anyone waiting",
  () =>
    planes(async (f) => {
      const turn = await f.turn(f.first);
      await f.say(turn, 1, { type: "question", text: "Which format?", options: [] });
      await f.until(async () => {
        await f.first.look();
        return (await f.item()).state === "awaiting_input";
      }, "the question");
      await f.answer(turn);
      await f.until(async () => {
        await f.first.look();
        return (await follower(f.db)) === undefined;
      }, "the end of the turn");
      expect(await f.turns()).toMatchObject([{ number: 1, state: "done" }]);
      const second = await f.plane();
      expect(await second.look()).toBeNull();
      expect(await second.orchestrator.answerQuestion("parquet")).toBe("answered");
      const next = await f.turn(second);
      expect(next.command.prompt).toContain("parquet");
      expect(await f.turns()).toMatchObject([{ number: 2, state: "away" }, { number: 1 }]);
    }),
  TIMEOUT,
);

test(
  "a message that starts the work over waits for the old turn, and its answer is not taken for the new one",
  () =>
    planes(async (f) => {
      const turn = await f.turn(f.first);
      const second = await f.plane();
      const message = { reason: "follow_up", body: "Write parquet", now: Date.now() } as const;
      await restart(f.db, await f.item(), message);
      await dispatch(f.db, { now: Date.now() });
      await second.look();
      expect(f.sent).toHaveLength(1);
      await f.answer(turn, { candidateSha: f.candidate });
      await dispatch(f.db, { now: Date.now() });
      const next = await f.turn(second);
      expect(next.command.prompt).toContain("Write parquet");
      expect(await f.turns()).toMatchObject([{ state: "away" }, { state: "cancelled" }]);
    }),
  TIMEOUT,
);

test("what a turn says or answers while its job just goes to sleep is not missed", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command, submit } = await f.admit(1);
    const turn = (await f.db.run((q) => itemTurnSteps(q, f.item.id)))!;
    await seed(f.db, (q) =>
      q.orm.insert(q.t.job).values({
        ...{ queue: JOB_KIND.resume, jobKey: "asking", payload: { itemId: f.item.id } },
        ...{ priority: 5, runAt: 0, maxAttempts: 10, createdAt: f.clock.at },
      }),
    );
    const lookAt = f.clock.at + 60_000;
    async function parks() {
      const job = (await claimNextJob(f.db, {
        ...{ workerId: "plane", now: f.clock.at, queues: [JOB_KIND.resume] },
      }))!;
      const follows = { execution: turn.id, kept: {} };
      await f.db.transaction((q) => parkTurnSteps(q, job, { turn: follows, lookAt }, f.clock.at));
      const { runAt } = (await listJobs(f.db)).find(({ id }) => id === job.id)!;
      await seed(f.db, (q) =>
        q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.id, job.id)),
      );
      return runAt;
    }
    let sequence = 0;
    const say = async (event: Parameters<typeof f.work.event>[0]["event"]) => {
      const { runId, generation, id: commandId } = command;
      const at = { runnerId: f.runnerId, runId, generation };
      const { token } = await f.work.issueGrant({ ...at, commandId });
      await f.work.event({ ...at, token, sequence: ++sequence, event });
    };
    expect(await parks()).toBe(lookAt);
    await say({ type: "plan", steps: [{ content: "Read", status: "pending" }] });
    expect(await parks()).toBe(f.clock.at + 30_000);
    await say({ type: "question", text: "Which format?", options: [] });
    expect(await parks()).toBe(f.clock.at);
    await submit();
    expect(await parks()).toBe(f.clock.at);
    expect((await getWorkItem(f.db, f.item.id))?.state).toBe("running");
  } finally {
    await f.close();
  }
});

for (const [ended, result] of [
  ["with a commit", { candidate: true }],
  ["as stopped", { cancelled: true, stopReason: "cancelled" }],
] as const)
  test(
    `a person who answers before the turn that asked has ended gets a new turn, also when that one ends ${ended}`,
    () =>
      planes(async (f) => {
        const turn = await f.turn(f.first);
        await f.say(turn, 1, { type: "question", text: "Which format?", options: [] });
        await f.until(async () => {
          await f.first.look();
          return (await f.item()).state === "awaiting_input";
        }, "the question");
        const second = await f.plane();
        expect(await second.orchestrator.answerQuestion("parquet")).toBe("answered");
        await second.look();
        expect(f.sent).toHaveLength(1);
        await f.answer(turn, "candidate" in result ? { candidateSha: f.candidate } : result);
        const next = await f.turn(second);
        expect(next.command.prompt).toContain("parquet");
        expect(await f.turns()).toMatchObject([
          { number: 2, state: "away" },
          { number: 1, state: "cancelled" },
        ]);
      }),
    TIMEOUT,
  );
