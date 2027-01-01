import { TEST_VMS } from "./vm-providers";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Db, IssueVmProvider, WorkspaceRole } from "../src/db";
import {
  handleIssueVmGrantRequest,
  ISSUE_VM_OWN_SPEND_PATH,
  issueVmAdmissionSteps,
  issueVmSpendSteps,
  issueVmSizes,
  issueVmWakeAdmissionSteps,
  markIssueVmAsleepSteps,
  markIssueVmAwakeSteps,
  recordIssueVmSteps,
  setIssueVmStateSteps,
} from "../src/issue-vm";
import { describePglite, withoutForeignKeys, type PgliteTestDb } from "./pglite-fixtures";

const HOUR = 3_600_000;
const NOV = Date.UTC(2026, 10, 1);
const ORIGIN = "http://127.0.0.1:8787";

const opened: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close();
});

async function connected(connect: () => Promise<PgliteTestDb>): Promise<Db> {
  const handle = await connect();
  opened.push(handle);
  await withoutForeignKeys(handle.db);
  return handle.db;
}

function call(
  db: Db,
  method: string,
  options: {
    body?: unknown;
    role?: WorkspaceRole;
    at?: number;
    path?: string;
    userId?: string;
  } = {},
) {
  return handleIssueVmGrantRequest(
    new Request(`${ORIGIN}${options.path ?? "/api/settings/issue-vm/spend"}`, {
      method,
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
    {
      db,
      csrfToken: "csrf",
      now: () => options.at ?? NOV + 14 * 24 * HOUR,
      principal: {
        workspaceId: "acme",
        userId: options.userId ?? (options.role === "member" ? "ada" : "admin"),
        role: options.role ?? "admin",
        authenticatedAt: 0,
        teamIds: [],
      },
    },
  );
}

const own = (db: Db, userId: string, at?: number, role: WorkspaceRole = "member") =>
  call(db, "GET", { path: ISSUE_VM_OWN_SPEND_PATH, userId, role, at });

const memberLimit = (db: Db, memberMonthlyLimitUsd: unknown) =>
  call(db, "PUT", { body: { memberMonthlyLimitUsd } });

async function awake(
  db: Db,
  id: string,
  provider: IssueVmProvider,
  from: number,
  to?: number,
  memberUserId = `owner-${id}`,
) {
  await db.run((q) =>
    recordIssueVmSteps(q, {
      id,
      workspaceId: "acme",
      itemId: `item-${id}`,
      memberUserId,
      provider,
      now: from,
    }),
  );
  expect(await db.run((q) => markIssueVmAwakeSteps(q, { id, generation: 0, now: from }))).toEqual({
    ok: true,
  });
  if (to !== undefined)
    expect(await db.run((q) => markIssueVmAsleepSteps(q, { id, generation: 0, now: to }))).toEqual({
      ok: true,
    });
}

function start(db: Db, provider: IssueVmProvider, at: number, memberUserId = "ada") {
  return db.run((q) =>
    issueVmAdmissionSteps(q, { workspaceId: "acme", memberUserId, provider, at }),
  );
}

function wake(db: Db, provider: IssueVmProvider, at: number, memberUserId = "ada") {
  return db.run((q) =>
    issueVmWakeAdmissionSteps(q, { workspaceId: "acme", memberUserId, provider, at }),
  );
}

function spent(db: Db, at: number) {
  return db.run((q) => issueVmSpendSteps(q, { workspaceId: "acme", at }));
}

test("the issue VM catalog has no duplicate size for any provider", () => {
  for (const sizes of Object.values(issueVmSizes(TEST_VMS)))
    expect(
      new Set(sizes.map(({ vcpus, memoryGb, diskGb }) => `${vcpus}/${memoryGb}/${diskGb}`)).size,
    ).toBe(sizes.length);
});

describePglite((connect) => {
  test("spend counts awake hours inside each UTC calendar month", async () => {
    const db = await connected(connect);
    await awake(db, "edge", "boat", NOV - HOUR, NOV + 2 * HOUR);
    await awake(db, "box", "boat", NOV + 10 * HOUR);
    await awake(db, "local", "host", NOV, NOV + 100 * HOUR);

    expect((await spent(db, NOV - HOUR / 2)).spentUsd).toBe(0.018);
    expect(await spent(db, NOV - 1)).toMatchObject({ month: "2026-10" });
    expect(await spent(db, NOV + 14 * HOUR)).toMatchObject({ month: "2026-11", spentUsd: 0.216 });
    expect((await spent(db, Date.UTC(2026, 11, 1) + 2 * HOUR)).spentUsd).toBe(0.072);

    await db.run((q) =>
      setIssueVmStateSteps(q, { id: "box", generation: 0, state: "deleted", now: NOV + 12 * HOUR }),
    );
    expect((await spent(db, NOV + 14 * HOUR)).spentUsd).toBe(0.144);
  });

  test("at the limit cloud starts and wakes wait, host microVMs start, and a raise lets them go", async () => {
    const db = await connected(connect);
    await call(db, "PUT", { body: { monthlyLimitUsd: 0.072 } });
    const at = NOV + 5 * HOUR;
    await awake(db, "one", "boat", NOV + HOUR, NOV + 2 * HOUR);
    expect(await start(db, "boat", at)).toEqual({ ok: true });
    expect(await wake(db, "exe-dev", at)).toEqual({ ok: true });

    await awake(db, "two", "boat", NOV + 3 * HOUR, NOV + 4 * HOUR);
    const refused = {
      ok: false,
      reason: "spend_limit",
      message:
        "The workspace has reached its monthly cloud VM limit. An admin can change it in Workspace › Virtual machines.",
    } as const;
    expect(await start(db, "boat", at)).toEqual(refused);
    expect(await start(db, "exe-dev", at)).toEqual(refused);
    expect(await wake(db, "boat", at)).toEqual(refused);
    expect(await start(db, "host", at)).toEqual({ ok: true });
    expect(await wake(db, "host", at)).toEqual({ ok: true });

    const raised = await call(db, "PUT", { body: { monthlyLimitUsd: 10 }, at });
    expect(await raised!.json()).toMatchObject({ monthlyLimitUsd: 10, spentUsd: 0.072 });
    expect(await start(db, "boat", at)).toEqual({ ok: true });
    expect(await wake(db, "boat", at)).toEqual({ ok: true });
  });

  test("the limit for each member holds the cloud starts and wakes of who reached it", async () => {
    const db = await connected(connect);
    const at = NOV + 5 * HOUR;
    await awake(db, "one", "boat", NOV, NOV + 3 * HOUR, "ada");
    await awake(db, "two", "boat", NOV, NOV + 2 * HOUR, "grace");
    expect(await (await own(db, "ada", at))!.json()).toEqual({
      month: "2026-11",
      spentUsd: 0.108,
      monthlyLimitUsd: 50,
    });

    expect(await (await memberLimit(db, 0.108))!.json()).toMatchObject({
      monthlyLimitUsd: 50,
      memberMonthlyLimitUsd: 0.108,
    });
    const refused = {
      ok: false,
      reason: "spend_limit",
      message:
        "The member this work runs for has reached their monthly cloud VM limit. An admin can change it in Workspace › Virtual machines.",
    } as const;
    expect(await start(db, "boat", at)).toEqual(refused);
    expect(await wake(db, "exe-dev", at)).toEqual(refused);
    expect(await start(db, "host", at)).toEqual({ ok: true });
    expect(await start(db, "boat", at, "grace")).toEqual({ ok: true });
    expect(await wake(db, "boat", at, "grace")).toEqual({ ok: true });
    expect(await (await own(db, "grace", at))!.json()).toEqual({
      month: "2026-11",
      spentUsd: 0.072,
      monthlyLimitUsd: 0.108,
    });

    await memberLimit(db, 1);
    expect(await start(db, "boat", at)).toEqual({ ok: true });
    expect(await wake(db, "boat", at)).toEqual({ ok: true });
  });

  test("a member's limit counts their spend in this workspace and this month only", async () => {
    const db = await connected(connect);
    await memberLimit(db, 0.036);
    await awake(db, "one", "boat", NOV, NOV + HOUR, "ada");
    expect(await start(db, "boat", NOV + 2 * HOUR)).toMatchObject({ reason: "spend_limit" });
    expect(await start(db, "boat", Date.UTC(2026, 11, 1))).toEqual({ ok: true });
    await db.run((q) => q.exec(q.orm.update(q.t.issueVm).set({ workspaceId: "other" })));
    expect(await start(db, "boat", NOV + 2 * HOUR)).toEqual({ ok: true });
  });

  test("nobody changes a limit through their own spend, and only admins set the one for each member", async () => {
    const db = await connected(connect);
    for (const role of ["member", "admin"] as const)
      expect(
        (
          await call(db, "PUT", {
            path: ISSUE_VM_OWN_SPEND_PATH,
            role,
            body: { monthlyLimitUsd: 5 },
          })
        )?.status,
      ).toBe(405);
    expect(
      (await call(db, "PUT", { role: "member", body: { memberMonthlyLimitUsd: 5 } }))?.status,
    ).toBe(403);
    for (const limit of [-1, null, "7", 1_000_001])
      expect((await memberLimit(db, limit))?.status).toBe(400);
    expect(await (await own(db, "ada"))!.json()).toMatchObject({ monthlyLimitUsd: 50 });
  });

  test("saving one of the two limits keeps the other", async () => {
    const db = await connected(connect);
    await memberLimit(db, 5);
    await call(db, "PUT", { body: { monthlyLimitUsd: 80 } });
    expect(await (await call(db, "GET"))!.json()).toMatchObject({
      monthlyLimitUsd: 80,
      memberMonthlyLimitUsd: 5,
    });
    await memberLimit(db, 7);
    expect(await (await call(db, "GET"))!.json()).toMatchObject({
      monthlyLimitUsd: 80,
      memberMonthlyLimitUsd: 7,
    });
    expect(await (await own(db, "admin", undefined, "admin"))!.json()).toMatchObject({
      monthlyLimitUsd: 7,
    });
  });

  test("only admins read the spend and prices and set the total limit, and bad values are refused", async () => {
    const db = await connected(connect);
    const refused = (await call(db, "GET", { role: "member" }))!;
    expect(refused.status).toBe(403);
    expect(Object.keys((await refused.json()) as object)).toEqual(["error"]);
    const read = await call(db, "GET");
    expect(read?.status).toBe(200);
    const spend = (await read!.json()) as { catalog: unknown };
    expect(spend).toMatchObject({
      monthlyLimitUsd: 50,
      spentUsd: 0,
      catalog: {
        checkedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        sizes: {
          "exe-dev": expect.any(Array),
          boat: expect.arrayContaining([
            { vcpus: 2, memoryGb: 4, diskGb: 51, hourlyUsd: 0.018, stoppedHourlyUsd: 0 },
          ]),
        },
      },
    });
    expect(
      (await call(db, "PUT", { role: "member", body: { monthlyLimitUsd: 500 } }))?.status,
    ).toBe(403);
    for (const body of [{ monthlyLimitUsd: -1 }, { monthlyLimitUsd: null }, { other: 1 }, {}])
      expect((await call(db, "PUT", { body }))?.status).toBe(400);
    expect((await call(db, "POST", { body: {} }))?.status).toBe(405);
  });

  test("an awake interval keeps its recorded price and an older null rate uses the catalog", async () => {
    const db = await connected(connect);
    await awake(db, "one", "boat", NOV, NOV + HOUR);
    await db.run((q) => q.exec(q.orm.update(q.t.issueVmAwake).set({ hourlyUsd: 2 })));
    expect((await spent(db, NOV + 3 * HOUR)).spentUsd).toBe(2);
    await db.run((q) => q.exec(q.orm.update(q.t.issueVmAwake).set({ hourlyUsd: null })));
    expect((await spent(db, NOV + 3 * HOUR)).spentUsd).toBe(0.036);
  });

  test("an unknown provider cannot start even before the workspace has spent anything", async () => {
    const db = await connected(connect);
    expect(await start(db, "removed", NOV)).toMatchObject({
      ok: false,
      reason: "spend_limit",
      message: expect.stringContaining("price is unknown"),
    });
  });

  test.each(["boat", "exe-dev"])(
    "a retired %s size uses the saved rate or holds cloud placement for that UTC month",
    async (provider) => {
      const db = await connected(connect);
      await awake(db, "one", provider, NOV, NOV + HOUR);
      const at = NOV + 2 * HOUR;
      const priced = await spent(db, at);
      expect(priced.spentUsd).toBeGreaterThan(0);
      await db.run((q) =>
        q.exec(
          q.orm.update(q.t.issueVm).set({ provisionedSize: { vcpus: 4, memoryGb: 8, diskGb: 20 } }),
        ),
      );
      expect((await spent(db, at)).spentUsd).toBe(priced.spentUsd);
      expect(await wake(db, provider, NOV + HOUR)).toEqual({ ok: true });
      expect(
        await db.run((q) =>
          markIssueVmAwakeSteps(q, { id: "one", generation: 0, now: NOV + HOUR }),
        ),
      ).toEqual({ ok: true });
      expect(
        await db.run((q) => markIssueVmAsleepSteps(q, { id: "one", generation: 0, now: at })),
      ).toEqual({
        ok: true,
      });
      expect((await spent(db, at)).spentUsd).toBeNull();
      const refused = {
        ok: false,
        reason: "spend_limit",
        message: expect.stringContaining("spend is unknown"),
      };
      expect(await start(db, "boat", at)).toMatchObject(refused);
      expect(await wake(db, "exe-dev", at)).toMatchObject(refused);
      expect(await start(db, "host", at)).toEqual({ ok: true });
      const raised = await call(db, "PUT", { body: { monthlyLimitUsd: 100 }, at });
      expect(await raised!.json()).toMatchObject({ monthlyLimitUsd: 100, spentUsd: null });
      expect(await start(db, provider, at)).toMatchObject(refused);
      const nextMonth = Date.UTC(2026, 11, 1);
      expect((await spent(db, nextMonth)).spentUsd).toBe(0);
      expect(await start(db, provider, nextMonth)).toEqual({ ok: true });
      expect(await wake(db, provider, nextMonth)).toEqual({ ok: true });
    },
  );

  test("spend that adds up to the limit reaches it despite floating point", async () => {
    const db = await connected(connect);
    await call(db, "PUT", { body: { monthlyLimitUsd: 0.36 } });
    for (let hour = 0; hour < 10; hour += 1)
      await awake(db, `vm-${hour}`, "boat", NOV + hour * HOUR, NOV + (hour + 1) * HOUR);
    expect((await spent(db, NOV + 20 * HOUR)).spentUsd).toBe(0.36);
    expect(await wake(db, "boat", NOV + 20 * HOUR)).toMatchObject({ reason: "spend_limit" });
  });

  test("a VM being deleted keeps costing until it is deleted, and a retried delete closes it", async () => {
    const db = await connected(connect);
    await awake(db, "gone", "boat", NOV);
    const move = (state: "deleting" | "deleted", now: number) =>
      db.run((q) => setIssueVmStateSteps(q, { id: "gone", generation: 0, state, now }));
    expect(await move("deleting", NOV + HOUR)).toEqual({ ok: true });
    expect((await spent(db, NOV + 3 * HOUR)).spentUsd).toBe(0.108);
    await db.run(function* (q) {
      yield* q.exec(
        q.orm
          .update(q.t.issueVm)
          .set({ state: "deleted", deletedAt: NOV + 3 * HOUR })
          .where(eq(q.t.issueVm.id, "gone")),
      );
    });
    expect(await move("deleted", NOV + 4 * HOUR)).toMatchObject({ ok: false, reason: "ended" });
    expect((await spent(db, NOV + 10 * HOUR)).spentUsd).toBe(0.144);
  });
});
