import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { listJobs, pgSchema, syncSteps, type JobContext, type JobHandler } from "../src/db";
import { registerInfraCosts, RUNNER_PRICES_PATH } from "../src/infra-costs";
import { issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { startDashboardFixture } from "./dashboard-fixture";
import { seed } from "./pglite-fixtures";

const HOUR = 3_600_000;
const DAY = HOUR * 24;
const TODAY = Date.UTC(2026, 11, 2);
const YESTERDAY = TODAY - DAY;

test("runner pricing and daily cost attribution through HTTP and the job handler", async () => {
  const fixture = await startDashboardFixture();
  try {
    const { db, origin } = fixture;
    const admin = await issueWorkspaceSession(db, {
      userId: "admin",
      workspaceId: "workspace",
      now: Date.now(),
    });
    function request(input?: unknown, member = false) {
      return fetch(origin + RUNNER_PRICES_PATH, {
        method: input ? "PUT" : "GET",
        headers: {
          cookie: member ? fixture.cookie : `${WORKSPACE_COOKIE}=${admin.token}`,
          "x-paws-csrf": member ? fixture.csrfToken : admin.session.csrfToken,
          "content-type": "application/json",
          origin,
        },
        ...(input ? { body: typeof input === "string" ? input : JSON.stringify(input) } : {}),
      });
    }
    const runner = (id: string) => ({
      id,
      name: id,
      ownerUserId: "admin",
      workspaceId: "workspace",
      status: "active",
      createdAt: 0,
    });
    const usage = (
      commandId: string,
      runnerId: string,
      itemId: string,
      from: number,
      hours: number,
    ) => ({
      commandId,
      runnerId,
      itemId,
      ownerUserId: "admin",
      role: "implementer",
      purpose: "work",
      startedAt: from,
      endedAt: from + hours * HOUR,
    });
    await seed(
      db,
      (q) => q.orm.insert(q.t.runner).values([runner("priced"), runner("unpriced")]),
      (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: "priced", capacity: 2 }),
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({
            ownerUserId: "admin",
            linearProjectId: "project",
            linearProjectName: "Project",
          })
          .where(eq(q.t.workItem.id, "PAS-1")),
      (q) =>
        q.orm.insert(q.t.workItemRepository).values({
          itemId: "PAS-1",
          owner: "acme",
          repo: "app",
          remoteUrl: "https://github.com/acme/app",
        }),
      (q) =>
        q.orm
          .insert(q.t.runnerExecutionUsage)
          .values([
            usage("a", "priced", "PAS-1", YESTERDAY, 12),
            usage("b", "priced", "PAS-2", YESTERDAY, 6),
            { ...usage("open", "priced", "PAS-1", YESTERDAY - DAY, 0), endedAt: null },
            usage("unpriced", "unpriced", "PAS-1", YESTERDAY, 12),
          ]),
      (q) =>
        q.orm.insert(q.t.issueVm).values({
          id: "vm",
          itemId: "PAS-1",
          memberUserId: "member",
          provider: "boat",
          workspaceId: "workspace",
          state: "asleep",
          createdAt: YESTERDAY - DAY,
          stateAt: YESTERDAY,
        }),
      (q) =>
        q.orm.insert(q.t.issueVmAwake).values([
          {
            id: "awake",
            issueVmId: "vm",
            startedAt: YESTERDAY - HOUR,
            endedAt: YESTERDAY + 2 * HOUR,
            hourlyUsd: 0.5,
          },
          { id: "open", issueVmId: "vm", startedAt: YESTERDAY + 2 * HOUR, hourlyUsd: 0.5 },
        ]),
    );
    expect((await request(undefined, true)).status).toBe(403);
    expect((await request("{", true)).status).toBe(403);
    expect((await request({ runnerId: "priced", monthlyUsd: 12.345 })).status).toBe(400);
    let tick: JobHandler | undefined;
    let now = TODAY;
    await registerInfraCosts(
      db,
      {
        register: (_queue, handler) => {
          tick = handler;
        },
      },
      () => now,
    );
    const jobs = await listJobs(db);
    const startup = jobs.find((job) => job.jobKey === null)!;
    const daily = jobs.find((job) => job.jobKey !== null)!;
    expect(daily.runAt).toBe(TODAY + HOUR / 2);
    const context: JobContext = {
      signal: new AbortController().signal,
      isCurrent: async () => true,
      isCurrentSteps: () => syncSteps(() => true),
      extendLease: async () => true,
    };
    const { infraCost } = pgSchema;
    const ledger = () =>
      db.orm
        .select()
        .from(infraCost)
        .orderBy(infraCost.day, infraCost.kind, infraCost.sourceId, infraCost.itemId);
    await tick!(startup, context);
    expect((await ledger()).map((row) => row.kind)).toEqual(["issue_vm", "issue_vm"]);
    expect((await request({ runnerId: "priced", monthlyUsd: 365 })).status).toBe(200);
    expect(await (await request()).json()).toEqual({
      runners: [
        { runnerId: "priced", name: "priced", monthlyUsd: 365 },
        { runnerId: "unpriced", name: "unpriced", monthlyUsd: null },
      ],
    });

    await tick!(startup, context);
    const first = await ledger();
    expect(await db.run((q) => q.all(q.orm.select().from(q.t.infraCostDay)))).toHaveLength(35);
    const yesterday = first.filter((row) => row.day === "2026-12-01");
    expect(
      yesterday.map(({ sourceId, itemId, seconds, amountMicros }) => ({
        sourceId,
        itemId,
        seconds,
        amountMicros,
      })),
    ).toEqual([
      { sourceId: "vm", itemId: "PAS-1", seconds: 7200n, amountMicros: 1_000_000n },
      { sourceId: "priced", itemId: "PAS-1", seconds: 43200n, amountMicros: 3_000_000n },
      { sourceId: "priced", itemId: "PAS-2", seconds: 21600n, amountMicros: 1_500_000n },
      { sourceId: "priced", itemId: null, seconds: 108000n, amountMicros: 7_500_000n },
    ]);
    expect(yesterday[0]).toMatchObject({
      ownerUserId: "member",
      linearProjectId: "project",
      linearProjectName: "Project",
      repository: "acme/app",
      provider: "boat",
      currency: "USD",
    });
    expect(yesterday[1]?.ownerUserId).toBe("admin");
    expect(
      first.find((row) => row.sourceId === "vm" && row.day === "2026-11-30")?.amountMicros,
    ).toBe(500_000n);

    now = daily.runAt;
    await tick!(daily, context);
    expect(await ledger()).toEqual(first);
    await seed(db, (q) => q.orm.delete(q.t.runnerCapacity));
    await tick!(daily, context);
    expect(
      (await ledger()).find(
        (row) => row.day === "2026-12-01" && row.itemId === "PAS-1" && row.kind === "runner",
      )?.amountMicros,
    ).toBe(6_000_000n);
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerCapacity).values({ runnerId: "priced", capacity: 2 }),
    );
    expect((await listJobs(db)).some((job) => job.runAt === daily.runAt + DAY)).toBe(true);
    await seed(db, (q) =>
      q.orm
        .insert(q.t.runnerExecutionUsage)
        .values([
          usage("extra-a", "priced", "PAS-1", YESTERDAY, 24),
          usage("extra-b", "priced", "PAS-2", YESTERDAY, 24),
        ]),
    );
    await tick!(daily, context);
    const overlap = (await ledger()).filter(
      (row) => row.day === "2026-12-01" && row.kind === "runner",
    );
    expect(overlap.map((row) => row.amountMicros)).toEqual([6_545_454n, 5_454_545n, 1n]);
    expect(overlap.at(-1)?.seconds).toBe(0n);
    await seed(
      db,
      (q) => q.orm.update(q.t.issueVm).set({ hostRunnerId: "priced" }),
      (q) => q.orm.update(q.t.issueVmAwake).set({ hourlyUsd: null }),
      (q) =>
        q.orm.insert(q.t.issueVmSpend).values({
          workspaceId: "workspace",
          monthlyLimitUsd: 50,
          boatHourlyUsd: 0.75,
          updatedAt: now,
        }),
    );
    await tick!(daily, context);
    const hosted = (await ledger()).filter((row) => row.day === "2026-12-01");
    expect(hosted[0]?.amountMicros).toBe(1_500_000n);
    expect(hosted[1]).toMatchObject({ seconds: 129600n, ownerUserId: "admin" });
    await seed(db, (q) => q.orm.update(q.t.issueVm).set({ provider: "host" }));
    await tick!(daily, context);
    expect(
      (await ledger()).find((row) => row.day === "2026-12-01" && row.itemId === "PAS-1"),
    ).toMatchObject({ kind: "runner", seconds: 136800n });
    await seed(db, (q) => q.orm.update(q.t.issueVm).set({ provider: "boat" }));

    expect((await request({ runnerId: "priced", monthlyUsd: null })).status).toBe(200);
    await tick!(daily, context);
    expect(
      (await ledger()).filter((row) => row.day === "2026-12-01").map((row) => row.kind),
    ).toEqual(["issue_vm"]);
  } finally {
    await fixture.close();
  }
});
