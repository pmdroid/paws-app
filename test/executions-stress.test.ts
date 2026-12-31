import { afterEach, expect, test } from "bun:test";
import { eq, isNull } from "drizzle-orm";
import {
  applyWorkItemEventSteps,
  askDeliverySteps,
  cancelItemExecutionsSteps,
  claimNextJobSteps,
  closeExpiredRunnerLeases,
  driveItemSteps,
  endMergeExecutionSteps,
  EXECUTION_ENDED_QUEUE,
  getWorkItemSteps,
  haltSteps,
  insertRunSteps,
  listAgentBindings,
  listWorkItems,
  markRunSteps,
  MERGE_EXECUTION,
  mergeCallInFlightSteps,
  recordItemCandidateSteps,
  repairExecutionsSteps,
  runnerWorkAssignmentSteps,
  setCurrentRunSteps,
  wakeWaitingJobSteps,
} from "../src/db";
import { actHere } from "../src/executions";
import type { RunnerCommand, RunnerEvent } from "../src/runner-protocol";
import { workspaceId as newId } from "../src/workspace";
import { bindFixtureAccounts, seed } from "./pglite-fixtures";
import { BASE, HEAD, NEXT_HEAD, workExecutionFixture } from "./work-execution-fixture";

type Fixture = Awaited<ReturnType<typeof workExecutionFixture>>;
type Plane = ReturnType<Fixture["plane"]>;
type Turn = Extract<RunnerCommand, { type: "run" }>;
type Item = Awaited<ReturnType<Fixture["addItem"]>> & { runnerId: string };

const server = Boolean(process.env.PAWS_TEST_DATABASE_URL);
const ITEMS = Number(process.env.STRESS_ITEMS ?? 8);
const ROUNDS = Number(process.env.STRESS_ROUNDS ?? (server ? 8 : 1));
const SEED = Number(process.env.STRESS_SEED ?? 7);
const open: Fixture[] = [];

afterEach(async () => {
  for (const f of open.splice(0)) await f.close();
});

/* Why: The same seed gives the same order of steps, so a failure can be tried again. */
function randomOf(start: number) {
  let state = start;
  const next = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
  return {
    pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!,
    some: <T>(from: readonly T[], share: number): T[] =>
      from
        .filter(() => next() < share)
        .map((one) => ({ one, at: next() }))
        .toSorted((a, b) => a.at - b.at)
        .map(({ one }) => one),
  };
}

/* Why: What the database itself refuses. Paws' own refusals, such as of fenced work, are right here. */
const broken = (error: unknown) => {
  const text = Bun.inspect(error);
  return /PostgresError|Failed query|TypeError/.test(text) ? text : null;
};

test("two control planes start, stop, answer and merge many items at once", async () => {
  const f = await workExecutionFixture(12);
  open.push(f);
  const { db, clock } = f;
  const now = () => clock.now();
  const planes = [f.plane("a"), f.plane("b")];
  const random = randomOf(SEED);
  const errors: string[] = [];
  const merges = new Map<string, number>();
  const items: Item[] = [];
  for (let at = 0; at < ITEMS; at++) {
    const runnerId = await f.addRunner(`vm-${at}`);
    await f.addAgent("codex", runnerId);
    items.push({ ...(await f.addItem(`item-${at}`, runnerId)), runnerId });
  }
  const bindings = await listAgentBindings(db, f.workspaceId);

  const safely = (name: string, step: () => Promise<unknown>) => async () => {
    try {
      return await step();
    } catch (error) {
      const text = broken(error);
      if (text) errors.push(`${name}: ${text.slice(0, 1500)}`);
      return null;
    }
  };
  const put = (itemId: string, set: Record<string, unknown>) =>
    seed(db, (q) => q.orm.update(q.t.workItem).set(set).where(eq(q.t.workItem.id, itemId)));
  const itemRun = async (itemId: string) =>
    (await db.run((q) => getWorkItemSteps(q, itemId)))!.currentRunId!;

  async function start({ item, runnerId }: Item, plane: Plane): Promise<Turn> {
    const runId = await itemRun(item.id);
    const before = await db.run((q) => runnerWorkAssignmentSteps(q, runId));
    const binding = bindings.find((one) => one.runnerId === runnerId)!;
    const command: Turn = {
      ...{ type: "run", id: newId(), runnerId, workspaceId: f.workspaceId, runId },
      ...{ issuedAt: now(), expiresAt: now() + 300_000, itemId: item.id },
      generation: (before?.generation ?? 0) + 1,
      repository: { id: f.repository, baseSha: BASE },
      profile: { agent: "codex", model: "model" },
      account: { accountId: binding.accountId, bindingId: binding.id },
      prompt: "Work on it.",
    } as Turn;
    await plane.work.assign(command);
    return command;
  }

  function steps(one: Item, turn: Turn | null) {
    const { item, runnerId } = one;
    const locked = <T>(run: Parameters<typeof db.transaction<T>>[0]) => db.transaction(run);
    const plane = () => random.pick(planes);
    const at = turn && { runnerId, runId: turn.runId, generation: turn.generation };
    const grant = async (by: Plane) => ({
      ...at!,
      token: (await by.work.issueGrant({ ...at!, commandId: turn!.id })).token,
    });
    const event = (sequence: number, sent: RunnerEvent) => async () => {
      const by = plane();
      return by.work.event({ ...(await grant(by)), sequence, event: sent });
    };
    const all: Record<string, () => Promise<unknown>> = {
      start: () => start(one, plane()),
      check: () => f.ask(`stress-${now()}`, {}, item.id),
      halt: () =>
        locked(function* (q) {
          const current = (yield* getWorkItemSteps(q, item.id, true))!;
          if (yield* mergeCallInFlightSteps(q, item.id)) return;
          yield* haltSteps(q, current, now());
        }),
      stop: () => locked((q) => cancelItemExecutionsSteps(q, item.id, "paused", now())),
      candidate: () =>
        locked((q) =>
          recordItemCandidateSteps(
            q,
            {
              ...{ itemId: item.id, sha: random.pick([HEAD, NEXT_HEAD]), recordedAt: now() },
              branch: `paws/${item.id}`,
            },
            { start: false },
          ),
        ),
      expire: () => closeExpiredRunnerLeases(db, now()),
      repair: () => locked((q) => repairExecutionsSteps(q, now())),
      drive: () => locked((q) => driveItemSteps(q, item.id, now())),
      endRun: () =>
        locked(function* (q) {
          const current = (yield* getWorkItemSteps(q, item.id))!;
          yield* markRunSteps(q, current.currentRunId!, "ended", now());
        }),
      nextRun: () =>
        locked(function* (q) {
          const current = (yield* getWorkItemSteps(q, item.id, true))!;
          yield* markRunSteps(q, current.currentRunId!, "ended", now());
          const next = yield* insertRunSteps(q, { itemId: item.id, now: now(), status: "active" });
          yield* setCurrentRunSteps(q, item.id, next.id, now());
        }),
      pass: () => plane().pass(),
      passAgain: () => plane().pass(),
      wake: () => wake(),
    };
    if (at)
      Object.assign(all, {
        acknowledge: () => plane().work.acknowledge(runnerId, turn.id),
        beat: () =>
          plane().work.heartbeat(runnerId, {}, undefined, undefined, [
            { runId: turn.runId, generation: turn.generation },
          ]),
        report: async () => {
          await event(1, { type: "progress", text: "Working." })();
          await event(2, { type: "checkpoint", reason: "stop", sha: NEXT_HEAD } as RunnerEvent)();
        },
        finish: () => plane().work.finish(turn.runId, turn.generation),
        cancel: () =>
          locked((q) =>
            planes[0]!.work.enqueueSteps(q, {
              ...{ id: newId(), type: "cancel", runId: turn.runId, runnerId },
              ...{ workspaceId: f.workspaceId, generation: turn.generation },
              ...{ issuedAt: now(), expiresAt: now() + 60_000 },
            }),
          ),
        answer: async () => {
          const by = plane();
          return by.results.submit({
            ...(await grant(by)),
            result: {
              ...{ executionId: newId(), commandId: turn.id, role: "implementer" },
              ...{ stopReason: "end_turn", timedOut: false, cancelled: false },
              ...{ authRequired: false, agentExited: true, account: turn.account },
            },
          });
        },
      });
    return all;
  }

  async function wake() {
    await db.transaction(function* (q) {
      const job = yield* claimNextJobSteps(q, {
        ...{ now: now(), queues: [EXECUTION_ENDED_QUEUE], leaseMs: 30_000, workerId: "wake" },
      });
      if (job)
        yield* wakeWaitingJobSteps(q, (job.payload as { execution: string }).execution, now());
    });
  }

  const merge = (item: Item["item"]) => async () => {
    const input = { itemId: item.id, repository: f.repository, number: 1, url: null };
    const act = actHere(db, clock, (q) =>
      askDeliverySteps(q, MERGE_EXECUTION, { ...input, head: HEAD, base: BASE }, now()),
    );
    await act.begin(function* (q) {
      const current = yield* getWorkItemSteps(q, item.id, true);
      if (current?.state !== "merge_queue") throw new Error("Not ready to merge.");
      if (yield* mergeCallInFlightSteps(q, item.id)) throw new Error("It merges already.");
    });
    merges.set(item.id, (merges.get(item.id) ?? 0) + 1);
    await act.end({ result: { merged: true, commit: NEXT_HEAD, outcome: "merged" } });
    await db.transaction(function* (q) {
      yield* getWorkItemSteps(q, item.id, true);
      yield* endMergeExecutionSteps(q, item.id, NEXT_HEAD, now());
      yield* applyWorkItemEventSteps(q, item.id, "merge_accepted", { now: now() });
    });
  };

  /* Why: The item's own job takes the answer of a turn in and then lets go of the machine. */
  async function takeAnswers() {
    const answered = await db.run((q) =>
      q.all(
        q.orm
          .select({ runId: q.t.runnerWork.runId, generation: q.t.runnerWork.generation })
          .from(q.t.runnerWork)
          .innerJoin(q.t.runnerResult, eq(q.t.runnerResult.commandId, q.t.runnerWork.commandId))
          .where(isNull(q.t.runnerWork.endedAt)),
      ),
    );
    for (const { runId, generation } of answered) await planes[0]!.work.finish(runId, generation);
  }

  async function settle() {
    await takeAnswers();
    for (let turn = 0; turn < 40; turn++) {
      clock.advance(200_000);
      await closeExpiredRunnerLeases(db, now());
      await Promise.all(
        items.map(async ({ runnerId }) => {
          const had = await db.run((q) => {
            const { runnerWork: w } = q.t;
            const { runId, generation, commandId } = w;
            return q.all(
              q.orm
                .select({ runId, generation, commandId })
                .from(w)
                .where(eq(w.runnerId, runnerId)),
            );
          });
          await planes[0]!.work.heartbeat(runnerId, {}, undefined, undefined, [], had);
        }),
      );
      let busy = false;
      while (await planes[turn % 2]!.pass()) busy = true;
      const left = await openOnes();
      if (!busy && left.length === 0) return;
    }
  }
  const openWork = () =>
    db.run((q) =>
      q.all(
        q.orm
          .select({ runId: q.t.runnerWork.runId })
          .from(q.t.runnerWork)
          .where(isNull(q.t.runnerWork.endedAt)),
      ),
    );
  const openOnes = () =>
    db.run((q) =>
      q.all(
        q.orm
          .select({
            id: q.t.execution.id,
            key: q.t.execution.key,
            state: q.t.execution.state,
            reason: q.t.execution.reason,
            starts: q.t.execution.starts,
          })
          .from(q.t.execution)
          .where(isNull(q.t.execution.endedAt)),
      ),
    );

  for (let round = 0; round < ROUNDS; round++) {
    for (const one of items) {
      const { id } = one.item;
      await put(id, { state: "running", cancelRequested: 0 });
      const last = await itemRun(id);
      await db.transaction(function* (q) {
        yield* markRunSteps(q, last, "ended", now());
        const run = yield* insertRunSteps(q, { itemId: id, now: now(), status: "active" });
        yield* setCurrentRunSteps(q, id, run.id, now());
      });
      await bindFixtureAccounts(db, one.runnerId, "codex");
    }
    const turns = await Promise.all(
      items.map((one, at) => safely("start", () => start(one, planes[at % 2]!))() as Promise<Turn>),
    );
    await Promise.all(
      items.map(({ runnerId }, at) =>
        turns[at] ? planes[at % 2]!.work.acknowledge(runnerId, turns[at]!.id) : null,
      ),
    );
    if (round % 3 === 2) clock.advance(181_000);
    const bursts = items.flatMap((one, at) => {
      const offered = steps(one, turns[at] ?? null);
      return random
        .some(Object.keys(offered), random.pick([0.1, 0.2, 0.4]))
        .map((name) => safely(name, offered[name]!));
    });
    await Promise.all(random.some(bursts, 1).map((run) => run()));
    await settle();
    expect(await openOnes()).toEqual([]);
    expect(await openWork()).toEqual([]);
  }
  await Promise.all(items.map(({ item }) => put(item.id, { state: "merge_queue" })));
  await Promise.all(
    items.flatMap((one) => {
      const others = steps(one, null);
      return [
        ...[1, 2, 3].map(() => safely("merge", merge(one.item))),
        safely("halt", others.halt!),
        safely("stop", others.stop!),
        safely("candidate", others.candidate!),
        safely("wake", others.wake!),
        safely("pass", others.repair!),
      ].map((run) => run());
    }),
  );
  expect(errors).toEqual([]);
  // Invariant: A stop can come before the merge, but not after it, and nothing merges twice.
  expect([...merges.values()].filter((times) => times !== 1)).toEqual([]);
  const merged = (await listWorkItems(db)).filter(({ state }) => state === "merged");
  expect(merged.map(({ id }) => id).toSorted()).toEqual([...merges.keys()].toSorted());
}, 120_000);
