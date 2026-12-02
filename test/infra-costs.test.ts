import { expect, test } from "bun:test";
import { listJobs, pgSchema, syncSteps, type JobContext, type JobHandler } from "../src/db";
import { registerInfraCosts, RUNNER_PRICES_PATH } from "../src/infra-costs";
import { startServer } from "../src/server";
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
    function request(input?: unknown, member = false, trusted = true) {
      return fetch(origin + RUNNER_PRICES_PATH, {
        method: input ? "PUT" : "GET",
        headers: {
          cookie: member ? fixture.cookie : `${WORKSPACE_COOKIE}=${admin.token}`,
          "x-paws-csrf": member ? fixture.csrfToken : trusted ? admin.session.csrfToken : "",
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
    await seed(
      db,
      (q) => q.orm.insert(q.t.runner).values([runner("priced"), runner("unpriced")]),
      (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: "priced", capacity: 2 }),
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
    expect((await request({ runnerId: "priced", monthlyUsd: 365 }, false, false)).status).toBe(403);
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
    expect((await ledger()).map((row) => row.kind)).toEqual(["issue_vm", "issue_vm"]);
    const local = startServer({ port: 0, hostname: "127.0.0.1", db });
    try {
      const csrf = /name="paws-csrf" content="([^"]+)"/.exec(
        await (await fetch(new URL("/dashboard", local.url))).text(),
      )?.[1];
      const url = new URL(RUNNER_PRICES_PATH, local.url);
      const put = { method: "PUT", body: JSON.stringify({ runnerId: "priced", monthlyUsd: 365 }) };
      expect((await fetch(url, put)).status).toBe(403);
      expect(csrf).toBeTruthy();
      expect((await fetch(url, { ...put, headers: { "x-paws-csrf": csrf! } })).status).toBe(200);
      expect(await (await fetch(url)).json()).toEqual({
        runners: [
          { runnerId: "priced", name: "priced", monthlyUsd: 365 },
          { runnerId: "unpriced", name: "unpriced", monthlyUsd: null },
        ],
      });
    } finally {
      await local.stop(true);
    }
    await tick!(startup, context);
    const first = await ledger();
    expect(first.filter((row) => row.kind === "runner")).toHaveLength(3);
    const yesterday = first.filter((row) => row.day === "2026-12-01");
    expect(yesterday.map((row) => row.amountMicros)).toEqual([
      1_000_000n,
      3_000_000n,
      1_500_000n,
      7_500_000n,
    ]);
    expect(
      first.find((row) => row.sourceId === "vm" && row.day === "2026-11-30")?.amountMicros,
    ).toBe(500_000n);
    now = daily.runAt;
    await tick!(daily, context);
    expect(await ledger()).toEqual(first);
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
    await seed(db, (q) => q.orm.update(q.t.issueVm).set({ state: "awake" }));
    await tick!(daily, context);
    expect(
      (await ledger()).find((row) => row.day === "2026-12-01" && row.kind === "issue_vm"),
    ).toMatchObject({ seconds: 86400n, amountMicros: 12_000_000n });
    expect((await request({ runnerId: "priced", monthlyUsd: 730 })).status).toBe(200);
    await tick!(startup, context);
    expect(
      (await ledger()).filter((row) => row.day === "2026-12-01" && row.kind === "runner"),
    ).toEqual(overlap);
  } finally {
    await fixture.close();
  }
});
