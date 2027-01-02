import { expect, test } from "bun:test";
import { listJobs, pgSchema, syncSteps, type JobContext, type JobHandler } from "../src/db";
import { registerInfraCosts } from "../src/infra-costs";
import { startDashboardFixture } from "./dashboard-fixture";
import { seed, workJobs } from "./pglite-fixtures";

const HOUR = 3_600_000;
const DAY = HOUR * 24;
const TODAY = Date.UTC(2026, 11, 2);
const YESTERDAY = TODAY - DAY;

test("the daily ledger charges VMs at their plugin's price and runners at nothing", async () => {
  const fixture = await startDashboardFixture();
  try {
    const { db } = fixture;
    const runner = (id: string) => ({
      id,
      name: id,
      ownerUserId: "admin",
      workspaceId: "workspace",
      status: "active" as const,
      createdAt: YESTERDAY,
      revokedAt: TODAY,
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
    const vm = (id: string, provider: string) => ({
      id,
      itemId: provider === "host" ? "PAS-2" : "PAS-1",
      memberUserId: "member",
      provider,
      workspaceId: "workspace",
      state: "asleep" as const,
      createdAt: YESTERDAY - DAY,
      stateAt: YESTERDAY,
      ...(provider === "host" ? { hostRunnerId: "machine" } : {}),
    });
    await seed(
      db,
      (q) => q.orm.insert(q.t.runner).values(runner("machine")),
      (q) =>
        q.orm
          .insert(q.t.runnerExecutionUsage)
          .values([
            usage("a", "machine", "PAS-1", YESTERDAY, 12),
            usage("b", "machine", "PAS-2", YESTERDAY, 6),
          ]),
      (q) => q.orm.insert(q.t.issueVm).values([vm("vm", "boat"), vm("hosted", "host")]),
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
          {
            id: "host",
            issueVmId: "hosted",
            startedAt: YESTERDAY,
            endedAt: YESTERDAY + 6 * HOUR,
            hourlyUsd: null,
          },
        ]),
      // Why: A day written before runner prices went away keeps its rows.
      (q) => q.orm.insert(q.t.infraCostDay).values({ day: "2026-11-29" }),
      (q) =>
        q.orm.insert(q.t.infraCost).values({
          day: "2026-11-29",
          kind: "runner",
          sourceId: "machine",
          itemId: "PAS-1",
          seconds: 3600n,
          amountMicros: 250_000n,
        }),
    );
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
    const jobs = await workJobs(db);
    const startup = jobs.find((job) => job.jobKey === "infra-costs.backfill")!;
    const daily = jobs.find((job) => job.jobKey !== "infra-costs.backfill")!;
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
    const first = await ledger();
    expect(
      first.map(({ day, kind, sourceId, amountMicros }) => [day, kind, sourceId, amountMicros]),
    ).toEqual([
      ["2026-11-29", "runner", "machine", 250_000n],
      ["2026-11-30", "issue_vm", "vm", 500_000n],
      ["2026-12-01", "issue_vm", "vm", 1_000_000n],
    ]);
    now = daily.runAt;
    await tick!(daily, context);
    expect(await ledger()).toEqual(first);
    expect((await listJobs(db)).some((job) => job.runAt === daily.runAt + DAY)).toBe(true);
    await seed(db, (q) => q.orm.update(q.t.issueVm).set({ state: "awake" }));
    await tick!(daily, context);
    expect(
      (await ledger()).filter((row) => row.day === "2026-12-01").map((row) => row.sourceId),
    ).toEqual(["vm"]);
    expect(
      (await ledger()).find((row) => row.day === "2026-12-01" && row.kind === "issue_vm"),
    ).toMatchObject({ seconds: 86400n, amountMicros: 12_000_000n });
  } finally {
    await fixture.close();
  }
});
