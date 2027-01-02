import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  heartbeatInstance,
  INSTANCE_DEAD_MS,
  listAgentBindings,
  listJobs,
  recoverOnStartup,
  removeAgentBinding,
  resumeUsagePauseNow,
} from "../src/db";
import { boundAccountSteps } from "./bound-runner-account";
import { bindFixtureAccounts, seed } from "./pglite-fixtures";
import { TEST_WORKSPACE } from "./start-work";
import { follower, turnPlanes } from "./turn-planes";

type Planes = Awaited<ReturnType<typeof turnPlanes>>;
type Plane = Planes["first"];
const TIMEOUT = 60_000;

const pauses = (f: Planes) => f.db.run((q) => q.all(q.orm.select().from(q.t.usagePause)));

/* Why: The only account reaches its limit, so nothing can go on for two hours. */
async function paused(
  body: (f: Planes) => Promise<void>,
  { names, before }: { names?: string[]; before?: (f: Planes) => Promise<void> } = {},
) {
  const f = await turnPlanes(names);
  try {
    await before?.(f);
    await f.start();
    const turn = await f.turn(f.first);
    const agentFailure = { kind: "usage_limit", resetsAt: Date.now() + 7_200_000 } as const;
    await f.answer(turn, { stopReason: "error", agentFailure });
    await f.until(async () => {
      await f.first.look();
      return (await follower(f.db)) !== undefined && (await pauses(f)).length === 1;
    }, "the pause");
    expect((await follower(f.db))!.runAt).toBeGreaterThan(Date.now() + 30_000);
    expect(f.sent).toHaveLength(1);
    await body(f);
  } finally {
    await f.close();
  }
}

async function finishes(f: Planes, planes: Plane[]) {
  await f.until(async () => {
    await Promise.all(planes.map((plane) => plane.look()));
    return f.sent.length === 2;
  }, "the next turn");
  const next = f.sent[1]!;
  expect(next.command.prompt).toContain("Previous attempt stopped: usage limit.");
  expect(await f.turns()).toMatchObject([{ number: 2 }, { number: 1 }]);
  expect(await pauses(f)).toEqual([]);
  await f.answer(next, { candidateSha: f.candidate });
  await f.until(async () => {
    await Promise.all(planes.map((plane) => plane.look()));
    return (await f.item()).state !== "running";
  }, "the answer");
  expect(f.sent).toHaveLength(2);
}

test(
  "a control plane that goes away during a pause leaves it to the next one",
  () =>
    paused(async (f) => {
      await heartbeatInstance(f.db, f.first.instanceId, Date.now() - 2 * INSTANCE_DEAD_MS);
      expect(await recoverOnStartup(f.db, Date.now())).toEqual([]);
      const second = await f.plane();
      expect(await second.look()).toBeNull();
      const [pause] = await pauses(f);
      expect(await resumeUsagePauseNow(f.db, pause!.runId, Date.now())).toBe(true);
      await finishes(f, [second]);
    }),
  TIMEOUT,
);

test(
  "two control planes that look at a pause at once start one turn after it",
  () =>
    paused(async (f) => {
      const second = await f.plane();
      const now = async () => {
        const { id } = (await follower(f.db))!;
        await seed(f.db, (q) => q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.id, id)));
      };
      await now();
      await Promise.all([f.first.look(), second.look()]);
      expect(await pauses(f)).toHaveLength(1);
      expect(f.sent).toHaveLength(1);
      expect((await follower(f.db))!.runAt).toBeGreaterThan(Date.now() + 30_000);
      const [pause] = await pauses(f);
      await resumeUsagePauseNow(f.db, pause!.runId, Date.now());
      await finishes(f, [f.first, second]);
    }),
  TIMEOUT,
);

test(
  "a stop during a pause ends it, and nothing starts any more",
  () =>
    paused(async (f) => {
      const second = await f.plane();
      const { id } = await f.item();
      expect(await second.orchestrator.pauseItem(id)).toBe(true);
      expect(await pauses(f)).toEqual([]);
      expect(await follower(f.db)).toBeUndefined();
      expect((await f.item()).state).toBe("paused");
      expect(await second.look()).toBeNull();
      const runs = await f.db.run((q) => q.all(q.orm.select().from(q.t.run)));
      expect(runs.filter(({ status }) => status === "active")).toEqual([]);
      expect(f.sent).toHaveLength(1);
      expect((await listJobs(f.db)).filter(({ status }) => status === "running")).toEqual([]);
    }),
  TIMEOUT,
);

test(
  "an account that is added during a pause takes the work at once",
  () =>
    paused(
      async (f) => {
        const [, runnerId] = f.runners;
        await bindFixtureAccounts(f.db, runnerId);
        await f.checkSignIn(runnerId!);
        await finishes(f, [f.first]);
        expect(f.sent[1]!.runnerId).toBe(runnerId!);
        const added = (await listAgentBindings(f.db, TEST_WORKSPACE)).find(
          (binding) => binding.runnerId === runnerId && binding.removedAt === null,
        );
        expect(f.sent[1]!.command.account?.accountId).toBe(added!.accountId);
      },
      {
        names: ["first", "second"],
        async before(f) {
          const [, runnerId] = f.runners;
          const { bindingId } = await f.db.run((q) => boundAccountSteps(q, runnerId!));
          await removeAgentBinding(f.db, {
            ...{ workspaceId: TEST_WORKSPACE, bindingId, now: Date.now() },
          });
        },
      },
    ),
  TIMEOUT,
);
